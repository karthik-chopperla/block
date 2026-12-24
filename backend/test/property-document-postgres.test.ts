import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { Pool } from 'pg';
import { assertPostgres17TestTarget, isolatedPostgresTestUrl } from './postgres-test-config';

const databaseUrl = isolatedPostgresTestUrl();

test('PostgreSQL persists property projections, revisions, transaction states, and idempotent events', {
  skip: !databaseUrl,
}, async () => {
  assert.ok(databaseUrl);
  const pool = new Pool({ connectionString: databaseUrl, max: 4 });
  const migration = readFileSync(
    path.join(__dirname, '..', 'migrations', '001_round5_postgres.sql'),
    'utf8',
  );
  const propertyId = `pg-property-${randomUUID()}`;
  const ownerA = `0x${randomBytes(20).toString('hex')}`;
  const ownerB = `0x${randomBytes(20).toString('hex')}`;
  const registeredHash = `0x${'1'.repeat(64)}`;
  const amendedHash = `0x${'2'.repeat(64)}`;
  const registrationTx = `0x${randomBytes(32).toString('hex')}`;
  const amendmentTx = `0x${randomBytes(32).toString('hex')}`;
  const transferTx = `0x${randomBytes(32).toString('hex')}`;
  const raceTx = `0x${randomBytes(32).toString('hex')}`;
  const rollbackPropertyId = `pg-rollback-${randomUUID()}`;
  const rollbackTx = `0x${randomBytes(32).toString('hex')}`;
  const submitter = `0x${randomBytes(20).toString('hex')}`;

  try {
    await assertPostgres17TestTarget(pool);
    await pool.query(migration);

    await pool.query('BEGIN');
    try {
      await pool.query(
        `INSERT INTO property_transactions
           (transaction_hash, property_id, operation, status, from_wallet, submitted_wallet, block_number)
         VALUES ($1,$2,'register','pending',$3,$3,NULL)`,
        [registrationTx, propertyId, submitter],
      );
      await pool.query(
        `INSERT INTO property_projection
           (property_id, current_owner, status, registered_at, last_transaction_hash, last_block_number)
         VALUES ($1,$2,'registered',now(),$3,101)`,
        [propertyId, ownerA, registrationTx],
      );
      await pool.query(
        `INSERT INTO property_revisions
           (property_id, revision_index, doc_hash, recorded_owner, submitter, note,
            file_url, transaction_hash, block_number, log_index, occurred_at)
         VALUES ($1,0,$2,$3,$4,'registration','private-object:revision-0',$5,101,0,now())`,
        [propertyId, registeredHash, ownerA, submitter, registrationTx],
      );
      await pool.query(
        `INSERT INTO property_ownership_history
           (property_id, previous_owner, new_owner, transaction_hash, block_number, log_index, occurred_at)
         VALUES ($1,$2,$3,$4,101,0,now())`,
        [propertyId, '0x0000000000000000000000000000000000000000', ownerA, registrationTx],
      );
      await pool.query(
        `INSERT INTO property_event_dedup
           (transaction_hash, log_index, block_number, event_name, property_id, block_hash)
         VALUES ($1,0,101,'PropertyRegistered',$2,$3)`,
        [registrationTx, propertyId, `0x${'a'.repeat(64)}`],
      );
      await pool.query(
        `INSERT INTO property_sync_blocks (block_number, block_hash, parent_hash, confirmation_depth)
         VALUES (101,$1,$2,12)`,
        [`0x${'a'.repeat(64)}`, `0x${'9'.repeat(64)}`],
      );
      await pool.query(
        `INSERT INTO property_sync_state (id, last_processed_block, canonical_block_hash)
         VALUES (1,101,$1)
         ON CONFLICT (id) DO UPDATE SET
           last_processed_block = EXCLUDED.last_processed_block,
           canonical_block_hash = EXCLUDED.canonical_block_hash`,
        [`0x${'a'.repeat(64)}`],
      );
      await pool.query(
        `UPDATE property_transactions
            SET status = 'confirmed', block_number = 101, reconciled_at = now()
          WHERE transaction_hash = $1 AND status = 'pending'`,
        [registrationTx],
      );
      await pool.query('COMMIT');
    } catch (error) {
      await pool.query('ROLLBACK');
      throw error;
    }

    await pool.query(
      `INSERT INTO property_transactions
         (transaction_hash, property_id, operation, status, from_wallet, submitted_wallet)
       VALUES ($1,$2,'amend','pending',$3,$3)`,
      [amendmentTx, propertyId, submitter],
    );
    await pool.query(
      `INSERT INTO property_revisions
         (property_id, revision_index, doc_hash, recorded_owner, submitter, note,
          file_url, transaction_hash, block_number, log_index, occurred_at)
       VALUES ($1,1,$2,$3,$4,'amendment','private-object:revision-1',$5,102,0,now())`,
      [propertyId, amendedHash, ownerA, submitter, amendmentTx],
    );
    await pool.query(
      `INSERT INTO property_event_dedup
         (transaction_hash, log_index, block_number, event_name, property_id, block_hash)
       VALUES ($1,0,102,'PropertyAmended',$2,$3)
       ON CONFLICT (transaction_hash, log_index) DO NOTHING`,
      [amendmentTx, propertyId, `0x${'b'.repeat(64)}`],
    );
    const duplicateAmendment = await pool.query(
      `INSERT INTO property_event_dedup
         (transaction_hash, log_index, block_number, event_name, property_id, block_hash)
       VALUES ($1,0,999,'PropertyAmended',$2,$3)
       ON CONFLICT (transaction_hash, log_index) DO NOTHING`,
      [amendmentTx, propertyId, `0x${'c'.repeat(64)}`],
    );
    assert.equal(duplicateAmendment.rowCount, 0);

    await pool.query(
      `INSERT INTO property_transactions
         (transaction_hash, property_id, operation, status, from_wallet, submitted_wallet)
       VALUES ($1,$2,'transfer','pending',$3,$3)`,
      [transferTx, propertyId, submitter],
    );
    await pool.query(
      `INSERT INTO property_ownership_history
         (property_id, previous_owner, new_owner, transaction_hash, block_number, log_index, occurred_at)
       VALUES ($1,$2,$3,$4,103,0,now())`,
      [propertyId, ownerA, ownerB, transferTx],
    );
    await pool.query(
      `INSERT INTO property_event_dedup
         (transaction_hash, log_index, block_number, event_name, property_id, block_hash)
       VALUES ($1,0,103,'OwnershipTransferred',$2,$3)`,
      [transferTx, propertyId, `0x${'d'.repeat(64)}`],
    );
    await pool.query(
      `UPDATE property_projection
          SET current_owner = $2, last_transaction_hash = $3, last_block_number = 103, updated_at = now()
        WHERE property_id = $1`,
      [propertyId, ownerB, transferTx],
    );
    await pool.query(
      `UPDATE property_transactions
          SET status = 'confirmed', block_number = 103, reconciled_at = now()
        WHERE transaction_hash = $1 AND status = 'pending'`,
      [transferTx],
    );
    await pool.query(
      `UPDATE property_transactions
          SET status = 'confirmed', block_number = 102, reconciled_at = now()
        WHERE transaction_hash = $1 AND status = 'pending'`,
      [amendmentTx],
    );

    const projection = await pool.query(
      `SELECT current_owner, last_transaction_hash, last_block_number
         FROM property_projection WHERE property_id = $1`,
      [propertyId],
    );
    assert.equal(projection.rows[0].current_owner.trim(), ownerB);
    assert.equal(projection.rows[0].last_transaction_hash.trim(), transferTx);
    assert.equal(Number(projection.rows[0].last_block_number), 103);
    const revisions = await pool.query(
      `SELECT revision_index, doc_hash, note
         FROM property_revisions
        WHERE property_id = $1
        ORDER BY revision_index`,
      [propertyId],
    );
    assert.deepEqual(revisions.rows.map((row) => Number(row.revision_index)), [0, 1]);
    assert.equal(revisions.rows[1].doc_hash.trim(), amendedHash);
    const ownership = await pool.query(
      `SELECT previous_owner, new_owner
         FROM property_ownership_history
        WHERE property_id = $1 ORDER BY block_number`,
      [propertyId],
    );
    assert.equal(ownership.rows[1].previous_owner.trim(), ownerA);
    assert.equal(ownership.rows[1].new_owner.trim(), ownerB);

    await pool.query(
      `INSERT INTO property_transactions
         (transaction_hash, property_id, operation, status, from_wallet, submitted_wallet)
       VALUES ($1,$2,'amend','pending',$3,$3)`,
      [raceTx, propertyId, submitter],
    );
    const concurrentReconciliation = await Promise.all([
      pool.query(
        `UPDATE property_transactions SET status = 'confirmed', reconciled_at = now()
          WHERE transaction_hash = $1 AND status = 'pending'`,
        [raceTx],
      ),
      pool.query(
        `UPDATE property_transactions SET status = 'reverted', reconciled_at = now()
          WHERE transaction_hash = $1 AND status = 'pending'`,
        [raceTx],
      ),
    ]);
    assert.equal(concurrentReconciliation.reduce((sum, result) => sum + (result.rowCount ?? 0), 0), 1);
    const finalRaceState = await pool.query(
      'SELECT status FROM property_transactions WHERE transaction_hash = $1',
      [raceTx],
    );
    assert.ok(['confirmed', 'reverted'].includes(finalRaceState.rows[0].status));

    const failedTx = `0x${randomBytes(32).toString('hex')}`;
    const revertedTx = `0x${randomBytes(32).toString('hex')}`;
    await pool.query(
      `INSERT INTO property_transactions
         (transaction_hash, property_id, operation, status, from_wallet, submitted_wallet, error_message)
       VALUES
         ($1,$3,'register','failed',$4,$4,'receipt reverted'),
         ($2,$3,'register','reverted',$4,$4,'canonical receipt reverted')`,
      [failedTx, revertedTx, propertyId, submitter],
    );
    const transactionStates = await pool.query(
      `SELECT status, count(*)::int AS count
         FROM property_transactions
        WHERE property_id = $1 AND transaction_hash <> $2
        GROUP BY status`,
      [propertyId, raceTx],
    );
    const states = new Map(transactionStates.rows.map((row) => [row.status, Number(row.count)]));
    assert.equal(states.get('confirmed'), 3);
    assert.equal(states.get('failed'), 1);
    assert.equal(states.get('reverted'), 1);

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO property_transactions
           (transaction_hash, property_id, operation, status, from_wallet)
         VALUES ($1,$2,'register','pending',$3)`,
        [rollbackTx, rollbackPropertyId, submitter],
      );
      await client.query(
        `INSERT INTO property_projection (property_id, current_owner, status)
         VALUES ($1,$2,'registered')`,
        [rollbackPropertyId, ownerA],
      );
      await client.query(
        `INSERT INTO property_revisions
           (property_id, revision_index, doc_hash, recorded_owner, submitter,
            transaction_hash, block_number, log_index)
         VALUES ($1,0,$2,$3,$4,$5,200,0)`,
        [propertyId, registeredHash, ownerA, submitter, registrationTx],
      );
      assert.fail('duplicate property revision should violate the uniqueness constraint');
    } catch (error) {
      await client.query('ROLLBACK');
      assert.equal((error as { code?: string }).code, '23505');
    } finally {
      client.release();
    }
    const rolledBack = await pool.query(
      `SELECT
         (SELECT count(*)::int FROM property_transactions WHERE transaction_hash = $1) AS transactions,
         (SELECT count(*)::int FROM property_projection WHERE property_id = $2) AS projections`,
      [rollbackTx, rollbackPropertyId],
    );
    assert.equal(rolledBack.rows[0].transactions, 0);
    assert.equal(rolledBack.rows[0].projections, 0);
  } finally {
    await pool.end();
  }
});

test('PostgreSQL persists document metadata, lifecycle audit, cleanup work, and rollback', {
  skip: !databaseUrl,
}, async () => {
  assert.ok(databaseUrl);
  const pool = new Pool({ connectionString: databaseUrl, max: 2 });
  const documentId = randomUUID();
  const rollbackDocumentId = randomUUID();
  const owner = `0x${randomBytes(20).toString('hex')}`;
  const hash = `0x${'a'.repeat(64)}`;
  const key = `documents/${randomUUID()}.pdf`;
  const rollbackKey = `documents/${randomUUID()}.pdf`;

  try {
    await assertPostgres17TestTarget(pool);
    await pool.query(
      `INSERT INTO documents
         (id, storage_filename, application_id, property_id, owner_wallet, uploader_wallet,
          content_hash, original_name, size_bytes, mime_type, category, lifecycle_status)
       VALUES ($1,$2,NULL,$3,$4,$4,$5,'deed.pdf',1024,'application/pdf','property_record','active')`,
      [documentId, key, `document-property-${randomUUID()}`, owner, hash],
    );
    await pool.query(
      `INSERT INTO document_lifecycle_events
         (document_id, actor_wallet, action, previous_status, new_status, details)
       VALUES ($1,$2,'upload_verified','uploading','active',$3::jsonb)`,
      [documentId, owner, JSON.stringify({ sha256: hash, bytes: 1024 })],
    );
    await pool.query(
      `UPDATE documents
          SET lifecycle_status = 'archived', archived_at = now(),
              archive_reason = 'retention test', integrity_verified_at = now()
        WHERE id = $1`,
      [documentId],
    );
    await pool.query(
      `INSERT INTO document_lifecycle_events
         (document_id, actor_wallet, action, previous_status, new_status)
       VALUES ($1,$2,'archived','active','archived')`,
      [documentId, owner],
    );
    await pool.query(
      `INSERT INTO document_object_cleanup_queue
         (object_key, reason, object_last_modified, status, attempts)
       VALUES ($1,'orphaned-object',now(),'retry',2)`,
      [rollbackKey],
    );
    await pool.query(
      `INSERT INTO document_storage_reconcile_state (id, last_object_key)
       VALUES (1,$1)
       ON CONFLICT (id) DO UPDATE SET last_object_key = EXCLUDED.last_object_key, updated_at = now()`,
      [key],
    );

    const persisted = await pool.query(
      `SELECT lifecycle_status, archived_at, integrity_verified_at, archive_reason
         FROM documents WHERE id = $1`,
      [documentId],
    );
    assert.equal(persisted.rows[0].lifecycle_status, 'archived');
    assert.ok(persisted.rows[0].archived_at);
    assert.ok(persisted.rows[0].integrity_verified_at);
    assert.equal(persisted.rows[0].archive_reason, 'retention test');
    const history = await pool.query(
      `SELECT action FROM document_lifecycle_events
        WHERE document_id = $1 ORDER BY id`,
      [documentId],
    );
    assert.deepEqual(history.rows.map((row) => row.action), ['upload_verified', 'archived']);
    const cleanup = await pool.query(
      'SELECT status, attempts FROM document_object_cleanup_queue WHERE object_key = $1',
      [rollbackKey],
    );
    assert.equal(cleanup.rows[0].status, 'retry');
    assert.equal(cleanup.rows[0].attempts, 2);

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO documents
           (id, storage_filename, property_id, owner_wallet, uploader_wallet,
            content_hash, original_name, size_bytes, mime_type)
         VALUES ($1,$2,'rollback-property',$3,$3,$4,'rollback.pdf',10,'application/pdf')`,
        [rollbackDocumentId, key, owner, hash],
      );
      assert.fail('duplicate storage object key should violate uniqueness');
    } catch (error) {
      await client.query('ROLLBACK');
      assert.equal((error as { code?: string }).code, '23505');
    } finally {
      client.release();
    }
    const rollbackCount = await pool.query(
      'SELECT count(*)::int AS count FROM documents WHERE id = $1',
      [rollbackDocumentId],
    );
    assert.equal(rollbackCount.rows[0].count, 0);
  } finally {
    await pool.query('DELETE FROM document_lifecycle_events WHERE document_id = $1', [documentId]);
    await pool.query('DELETE FROM documents WHERE id = $1', [documentId]);
    await pool.query('DELETE FROM document_object_cleanup_queue WHERE object_key = $1', [rollbackKey]);
    await pool.query(
      `UPDATE document_storage_reconcile_state
          SET last_object_key = NULL, updated_at = now()
        WHERE id = 1 AND last_object_key = $1`,
      [key],
    );
    await pool.end();
  }
});
