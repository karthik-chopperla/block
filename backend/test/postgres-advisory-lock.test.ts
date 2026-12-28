import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Pool, PoolClient } from 'pg';
import { withPostgresAdvisoryTransactionLock } from '../postgres-advisory-lock';

function fakePool(
  query: (sql: string, values?: unknown[]) => Promise<void>,
  release: (error?: Error | boolean) => void = () => undefined,
): Pick<Pool, 'connect'> {
  const client = {
    query: async (sql: string, values?: unknown[]) => {
      await query(sql, values);
      return { rows: [] };
    },
    release,
  } as unknown as PoolClient;
  return {
    connect: async () => client,
  } as Pick<Pool, 'connect'>;
}

test('PostgreSQL advisory lock wraps work in a transaction and commits on success', async () => {
  const calls: string[] = [];
  let dispatched = false;
  const pool = fakePool(async (sql, values) => {
    calls.push(sql);
    if (sql.includes('pg_advisory_xact_lock')) {
      assert.deepEqual(values, ['startup-reconcile']);
      assert.equal(dispatched, false);
    }
  }, () => calls.push('RELEASE'));

  const result = await withPostgresAdvisoryTransactionLock(
    pool,
    'startup-reconcile',
    async () => {
      dispatched = true;
      calls.push('WORK');
      return 'done';
    },
  );

  assert.equal(result, 'done');
  assert.deepEqual(calls, [
    'BEGIN',
    'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
    'WORK',
    'COMMIT',
    'RELEASE',
  ]);
});

test('PostgreSQL advisory lock rolls back and releases after work fails', async () => {
  const calls: string[] = [];
  const pool = fakePool(async (sql) => {
    calls.push(sql);
  }, () => {
    calls.push('RELEASE');
  });

  await assert.rejects(
    withPostgresAdvisoryTransactionLock(pool, 'startup-reconcile', async () => {
      throw new Error('reconciliation failed');
    }),
    /reconciliation failed/,
  );

  assert.deepEqual(calls, [
    'BEGIN',
    'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
    'ROLLBACK',
    'RELEASE',
  ]);
});

test('PostgreSQL coordination failure never invokes reconciliation work', async () => {
  const calls: string[] = [];
  let releasedWithError: Error | boolean | undefined;
  let dispatched = false;
  const pool = fakePool(async (sql) => {
    calls.push(sql);
    if (sql.includes('pg_advisory_xact_lock')) {
      throw new Error('coordination unavailable');
    }
  }, (error) => {
    releasedWithError = error;
  });

  await assert.rejects(
    withPostgresAdvisoryTransactionLock(pool, 'startup-reconcile', async () => {
      dispatched = true;
    }),
    /coordination unavailable/,
  );

  assert.equal(dispatched, false);
  assert.deepEqual(calls, [
    'BEGIN',
    'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
    'ROLLBACK',
  ]);
  assert.ok(releasedWithError instanceof Error);
});

test('PostgreSQL advisory lock destroys a client whose transaction cannot roll back', async () => {
  let releasedWithError: Error | boolean | undefined;
  const pool = fakePool(async (sql) => {
    if (sql === 'ROLLBACK') throw new Error('connection lost');
  }, (error) => {
    releasedWithError = error;
  });

  await assert.rejects(
    withPostgresAdvisoryTransactionLock(pool, 'startup-reconcile', async () => {
      throw new Error('reconciliation failed');
    }),
    /reconciliation failed/,
  );

  assert.ok(releasedWithError instanceof Error);
});
