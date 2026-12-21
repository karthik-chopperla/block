import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Pool } from 'pg';
import {
  OwnershipDatabase,
  OwnershipQueryResult,
  reconcileOwnershipInPostgres,
} from '../ownership-sync-storage';

test('PostgreSQL integration environment is explicitly available', { skip: true }, async () => {
  const databaseUrl = process.env.POSTGRES_TEST_DATABASE_URL;
  assert.ok(databaseUrl, 'POSTGRES_TEST_DATABASE_URL is required');

  const pool = new Pool({
    connectionString: databaseUrl,
    ssl: process.env.POSTGRES_TEST_SSL === 'true'
      ? { rejectUnauthorized: true }
      : false,
  });
  const client = await pool.connect();
  try {
    const migration = fs.readFileSync(
      path.join(process.cwd(), 'migrations', '001_round5_postgres.sql'),
      'utf-8',
    );
    await client.query(migration);
    await client.query('BEGIN');
    await client.query(
      `INSERT INTO lawyer_applications
       (id, full_name, email, wallet_address, bar_license_number, jurisdiction,
        reason, status, submitted_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       ON CONFLICT (id) DO NOTHING`,
      [
        '11111111-1111-4111-8111-111111111111',
        'Integration Test',
        'integration@example.com',
        '0x0000000000000000000000000000000000000999',
        'BAR-INTEGRATION',
        'Test',
        '',
        'pending',
        new Date(),
      ],
    );
    await client.query('COMMIT');
    const result = await client.query(
      'SELECT count(*)::int AS count FROM lawyer_applications',
    );
    assert.equal(result.rows[0].count >= 1, true);
  } finally {
    client.release();
    await pool.end();
  }
});

const ownershipTestDatabaseUrl = process.env.POSTGRES_TEST_DATABASE_URL;
const ownershipIntegrationEnabled = Boolean(
  ownershipTestDatabaseUrl
  && ownershipTestDatabaseUrl !== process.env.DATABASE_URL,
);

test(
  'PostgreSQL reconciliation supports multiple properties without weakening event uniqueness',
  { skip: !ownershipIntegrationEnabled },
  async () => {
    const databaseUrl = process.env.POSTGRES_TEST_DATABASE_URL;
    assert.ok(databaseUrl);

    const pool = new Pool({
      connectionString: databaseUrl,
      connectionTimeoutMillis: 10_000,
      ssl: process.env.POSTGRES_TEST_SSL === 'true'
        ? { rejectUnauthorized: true }
        : false,
    });
    const client = await pool.connect();
    try {
      const migration = fs.readFileSync(
        path.join(__dirname, '..', 'migrations', '001_round5_postgres.sql'),
        'utf-8',
      );
      await client.query(migration);
      await client.query(migration);
      await client.query('BEGIN');
      let reconciliationTransactionOpen = true;

      const query = async (
        sql: string,
        values: unknown[] = [],
      ): Promise<OwnershipQueryResult> => {
        const result = await client.query(sql, values as never[]);
        return { rows: result.rows as Record<string, unknown>[] };
      };
      const database: OwnershipDatabase = {
        query,
        async connect() {
          return {
            async query(sql, values = []) {
              const statement = sql.trim().toUpperCase();
              if (statement === 'BEGIN' || statement === 'COMMIT') return { rows: [] };
              if (statement === 'ROLLBACK') {
                await client.query('ROLLBACK');
                return { rows: [] };
              }
              return query(sql, values);
            },
            release() {},
          };
        },
      };

      const suffix = randomUUID();
      const propertyIds = [`RECON-ONE-${suffix}`, `RECON-TWO-${suffix}`];
      const owners = [
        '0x0000000000000000000000000000000000000001',
        '0x0000000000000000000000000000000000000002',
      ];
      const eventHash = `0x${'a'.repeat(64)}`;
      const readOwner = async (propertyId: string) =>
        propertyId === propertyIds[0] ? owners[0] : owners[1];

      try {
        await client.query(
          `INSERT INTO property_ownership
             (property_id, owner_wallet, block_number, transaction_hash, log_index)
           VALUES ($1, $2, 1, $3, 11)`,
          [propertyIds[0], owners[0], eventHash],
        );
        const first = await reconcileOwnershipInPostgres(database, propertyIds, readOwner);
        const repeated = await reconcileOwnershipInPostgres(database, propertyIds, readOwner);
        assert.equal(first.ownership[propertyIds[0]].source, 'reconciliation');
        assert.equal(repeated.ownership[propertyIds[1]].source, 'reconciliation');

        const reconciledRows = await client.query(
          `SELECT count(*)::int AS count
             FROM ownership_reconciled_state
            WHERE property_id = ANY($1::varchar[])`,
          [propertyIds],
        );
        assert.equal(reconciledRows.rows[0].count, 2);
        const eventRecord = await client.query(
          `SELECT transaction_hash, log_index
             FROM property_ownership
            WHERE property_id = $1`,
          [propertyIds[0]],
        );
        assert.equal(eventRecord.rows[0].transaction_hash.trim(), eventHash);
        assert.equal(eventRecord.rows[0].log_index, 11);

        await client.query('ROLLBACK');
        reconciliationTransactionOpen = false;
        const uniquenessHash = `0x${'b'.repeat(64)}`;
        const uniquenessClient = await pool.connect();
        try {
          await uniquenessClient.query('BEGIN');
          await uniquenessClient.query(
            `INSERT INTO property_ownership
               (property_id, owner_wallet, block_number, transaction_hash, log_index)
             VALUES ($1, $2, 1, $3, 0)`,
            [`EVENT-ONE-${suffix}`, owners[0], uniquenessHash],
          );
          await assert.rejects(
            uniquenessClient.query(
              `INSERT INTO property_ownership
                 (property_id, owner_wallet, block_number, transaction_hash, log_index)
               VALUES ($1, $2, 1, $3, 0)`,
              [`EVENT-TWO-${suffix}`, owners[1], uniquenessHash],
            ),
            (error: NodeJS.ErrnoException & { code?: string }) => error.code === '23505',
          );
        } finally {
          uniquenessClient.release(true);
        }
      } finally {
        if (reconciliationTransactionOpen) await client.query('ROLLBACK');
      }
    } finally {
      client.release();
      await pool.end();
    }
  },
);
