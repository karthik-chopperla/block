import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Pool } from 'pg';
import { assertPostgres17TestTarget, isolatedPostgresTestUrl } from './postgres-test-config';

const databaseUrl = isolatedPostgresTestUrl();

test('PostgreSQL migration applies atomically to an isolated empty schema and is repeatable', {
  skip: !databaseUrl,
}, async () => {
  assert.ok(databaseUrl);
  const pool = new Pool({ connectionString: databaseUrl, max: 1 });
  await assertPostgres17TestTarget(pool);
  const client = await pool.connect();
  const schema = `acceptance_${randomUUID().replace(/-/g, '')}`;
  const migration = readFileSync(
    path.join(__dirname, '..', 'migrations', '001_round5_postgres.sql'),
    'utf8',
  );
  const requiredTables = [
    'lawyer_applications',
    'lawyer_application_decisions',
    'auth_sessions',
    'documents',
    'document_lifecycle_events',
    'document_object_cleanup_queue',
    'document_storage_reconcile_state',
    'document_access_assignments',
    'lawyer_assignment_events',
    'lawyer_reviews',
    'lawyer_review_decisions',
    'document_access_events',
    'ownership_sync_state',
    'property_ownership',
    'ownership_reconciled_state',
    'ownership_block_hashes',
    'ownership_event_dedup',
    'property_projection',
    'property_revisions',
    'property_transactions',
    'property_ownership_history',
    'property_sync_state',
    'property_sync_blocks',
    'property_event_dedup',
  ];

  try {
    await client.query(`CREATE SCHEMA "${schema}"`);
    await client.query(`SET search_path TO "${schema}"`);

    await client.query('BEGIN');
    await client.query(migration);
    await client.query('ROLLBACK');
    const rolledBack = await client.query<{ relation: string | null }>(
      `SELECT to_regclass('lawyer_applications')::text AS relation`,
    );
    assert.equal(rolledBack.rows[0].relation, null);

    await client.query('BEGIN');
    await client.query(migration);
    await client.query('COMMIT');
    await client.query(migration);

    const tables = await client.query<{ tablename: string }>(
      `SELECT tablename
         FROM pg_tables
        WHERE schemaname = $1`,
      [schema],
    );
    const tableNames = new Set(tables.rows.map((row) => row.tablename));
    for (const table of requiredTables) assert.ok(tableNames.has(table), `missing table ${table}`);

    const columnTypes = await client.query<{ table_name: string; column_name: string; data_type: string }>(
      `SELECT table_name, column_name, data_type
         FROM information_schema.columns
        WHERE table_schema = $1`,
      [schema],
    );
    const typeByColumn = new Map(
      columnTypes.rows.map((row) => [`${row.table_name}.${row.column_name}`, row.data_type]),
    );
    const requiredColumnTypes: Record<string, string> = {
      'auth_sessions.token_hash': 'character',
      'auth_sessions.expires_at': 'timestamp with time zone',
      'documents.id': 'uuid',
      'documents.size_bytes': 'bigint',
      'documents.lifecycle_status': 'character varying',
      'document_lifecycle_events.details': 'jsonb',
      'document_access_assignments.id': 'bigint',
      'lawyer_reviews.recommendation': 'character varying',
      'property_projection.current_owner': 'character',
      'property_revisions.revision_index': 'bigint',
      'property_transactions.block_number': 'bigint',
      'property_sync_blocks.confirmation_depth': 'integer',
      'property_event_dedup.block_hash': 'character',
    };
    for (const [column, dataType] of Object.entries(requiredColumnTypes)) {
      assert.equal(typeByColumn.get(column), dataType, `unexpected type for ${column}`);
    }

    const requiredIndexes = [
      'lawyer_applications_active_wallet_uq',
      'lawyer_application_decisions_application_idx',
      'auth_sessions_wallet_idx',
      'auth_sessions_expiry_idx',
      'documents_owner_wallet_idx',
      'documents_application_id_idx',
      'documents_property_id_idx',
      'documents_lifecycle_category_idx',
      'documents_content_hash_idx',
      'document_lifecycle_events_document_idx',
      'document_object_cleanup_ready_idx',
      'document_access_assignments_id_uq',
      'lawyer_assignment_events_assignment_idx',
      'lawyer_reviews_assignment_document_uq',
      'lawyer_reviews_assignment_general_uq',
      'lawyer_reviews_lawyer_status_idx',
      'lawyer_reviews_property_idx',
      'lawyer_reviews_application_idx',
      'lawyer_review_decisions_review_idx',
      'document_access_assignments_application_uq',
      'document_access_assignments_property_uq',
      'document_access_assignments_lawyer_idx',
      'property_revisions_property_idx',
      'property_transactions_property_idx',
      'property_transactions_status_idx',
      'lawyer_applications_pkey',
      'lawyer_application_decisions_pkey',
      'auth_sessions_pkey',
      'documents_pkey',
      'document_lifecycle_events_pkey',
      'document_object_cleanup_queue_pkey',
      'document_storage_reconcile_state_pkey',
      'lawyer_assignment_events_pkey',
      'lawyer_reviews_pkey',
      'lawyer_review_decisions_pkey',
      'document_access_events_pkey',
      'ownership_sync_state_pkey',
      'property_ownership_pkey',
      'ownership_reconciled_state_pkey',
      'ownership_block_hashes_pkey',
      'ownership_event_dedup_pkey',
      'property_projection_pkey',
      'property_ownership_transaction_hash_log_index_key',
      'property_revisions_transaction_hash_log_index_key',
      'property_revisions_property_id_revision_index_key',
      'property_transactions_pkey',
      'property_ownership_history_transaction_hash_log_index_key',
      'property_sync_state_pkey',
      'property_sync_blocks_pkey',
      'property_event_dedup_pkey',
    ];
    const indexes = await client.query<{ indexname: string; indexdef: string }>(
      `SELECT indexname, indexdef
         FROM pg_indexes
        WHERE schemaname = $1`,
      [schema],
    );
    const indexNames = new Set(indexes.rows.map((row) => row.indexname));
    for (const index of requiredIndexes) assert.ok(indexNames.has(index), `missing index ${index}`);
    for (const index of requiredIndexes.filter((name) =>
      name.endsWith('_uq') || name.endsWith('_key') || name.endsWith('_pkey')
    )) {
      const definition = indexes.rows.find((row) => row.indexname === index)?.indexdef ?? '';
      assert.match(definition, /CREATE UNIQUE INDEX/i, `expected ${index} to enforce uniqueness`);
    }

    const foreignKeys = await client.query<{ count: number }>(
      `SELECT count(*)::int AS count
         FROM pg_constraint
        WHERE contype = 'f'
          AND connamespace = $1::regnamespace`,
      [schema],
    );
    assert.equal(foreignKeys.rows[0].count, 6);

    await assert.rejects(
      client.query(
        `INSERT INTO document_lifecycle_events
           (document_id, action, previous_status, new_status)
         VALUES ($1,'archived','active','archived')`,
        [randomUUID()],
      ),
      (error: NodeJS.ErrnoException & { code?: string }) => error.code === '23503',
    );

    const transactionHash = `0x${'a'.repeat(64)}`;
    await client.query('BEGIN');
    await client.query(
      `INSERT INTO property_projection (property_id, current_owner, status)
       VALUES ($1, $2, 'registered')`,
      [`rollback-${randomUUID()}`, '0x0000000000000000000000000000000000000001'],
    );
    await client.query('ROLLBACK');
    const rollbackCount = await client.query<{ count: number }>(
      `SELECT count(*)::int AS count
         FROM property_projection
        WHERE property_id LIKE 'rollback-%'`,
    );
    assert.equal(rollbackCount.rows[0].count, 0);

    const suffix = randomUUID();
    const wallet = `0x${'b'.repeat(40)}`;
    await client.query(
      `INSERT INTO lawyer_applications
         (id, full_name, email, wallet_address, bar_license_number, jurisdiction, status, submitted_at)
       VALUES ($1,$2,$3,$4,$5,$6,'pending',now())`,
      [randomUUID(), 'Migration Test Lawyer', `${suffix}@example.test`, wallet, suffix, 'test'],
    );
    await assert.rejects(
      client.query(
        `INSERT INTO lawyer_applications
           (id, full_name, email, wallet_address, bar_license_number, jurisdiction, status, submitted_at)
         VALUES ($1,$2,$3,$4,$5,$6,'pending',now())`,
        [randomUUID(), 'Duplicate Test Lawyer', `${randomUUID()}@example.test`, wallet, suffix, 'test'],
      ),
      (error: NodeJS.ErrnoException & { code?: string }) => error.code === '23505',
    );
    await client.query(
      `INSERT INTO property_event_dedup
         (transaction_hash, log_index, block_number, event_name, property_id, block_hash)
       VALUES ($1,0,1,'PropertyRegistered','test-property',$2)`,
      [transactionHash, `0x${'c'.repeat(64)}`],
    );
    await assert.rejects(
      client.query(
        `INSERT INTO property_event_dedup
           (transaction_hash, log_index, block_number, event_name, property_id, block_hash)
         VALUES ($1,0,2,'PropertyAmended','other-property',$2)`,
        [transactionHash, `0x${'d'.repeat(64)}`],
      ),
      (error: NodeJS.ErrnoException & { code?: string }) => error.code === '23505',
    );
  } finally {
    try {
      await client.query('RESET search_path');
      await client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    } finally {
      client.release();
      await pool.end();
    }
  }
});
