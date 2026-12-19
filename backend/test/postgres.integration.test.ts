import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Pool } from 'pg';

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
