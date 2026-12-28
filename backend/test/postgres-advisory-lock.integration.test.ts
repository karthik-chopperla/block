import assert from 'node:assert/strict';
import { spawn, ChildProcess } from 'node:child_process';
import path from 'node:path';
import { test } from 'node:test';
import { Pool } from 'pg';
import {
  STARTUP_PROPERTY_TRANSACTION_RECONCILIATION_LOCK,
  withPostgresAdvisoryTransactionLock,
} from '../postgres-advisory-lock';
import { assertPostgres17TestTarget, isolatedPostgresTestUrl } from './postgres-test-config';

const databaseUrl = isolatedPostgresTestUrl();

test(
  'PostgreSQL advisory lock serializes startup reconciliation across replicas',
  { skip: !databaseUrl },
  async (t) => {
    assert.ok(databaseUrl);
    const firstReplicaPool = new Pool({ connectionString: databaseUrl, max: 1 });
    const secondReplicaPool = new Pool({ connectionString: databaseUrl, max: 1 });
    const observerPool = new Pool({ connectionString: databaseUrl, max: 1 });

    try {
      await assertPostgres17TestTarget(observerPool);

      await t.test('independent connections contend until the current job commits', async () => {
        let releaseFirstWork!: () => void;
        let signalFirstWorkStarted!: () => void;
        const holdFirstWork = new Promise<void>((resolve) => {
          releaseFirstWork = resolve;
        });
        const firstWorkStarted = new Promise<void>((resolve) => {
          signalFirstWorkStarted = resolve;
        });
        let activeJobs = 0;
        let maximumActiveJobs = 0;
        let secondEntered = false;

        const firstJob = withPostgresAdvisoryTransactionLock(
          firstReplicaPool,
          STARTUP_PROPERTY_TRANSACTION_RECONCILIATION_LOCK,
          async () => {
            activeJobs += 1;
            maximumActiveJobs = Math.max(maximumActiveJobs, activeJobs);
            signalFirstWorkStarted();
            await holdFirstWork;
            activeJobs -= 1;
          },
        );
        await firstWorkStarted;

        const secondJob = withPostgresAdvisoryTransactionLock(
          secondReplicaPool,
          STARTUP_PROPERTY_TRANSACTION_RECONCILIATION_LOCK,
          async () => {
            secondEntered = true;
            activeJobs += 1;
            maximumActiveJobs = Math.max(maximumActiveJobs, activeJobs);
            activeJobs -= 1;
          },
        );

        try {
          await waitForAdvisoryLockWaiter(observerPool);
          assert.equal(secondEntered, false);
        } finally {
          releaseFirstWork();
        }

        await Promise.all([firstJob, secondJob]);
        assert.equal(secondEntered, true);
        assert.equal(maximumActiveJobs, 1);
      });

      await t.test('a failed job releases the lock for another replica', async () => {
        await assert.rejects(
          withPostgresAdvisoryTransactionLock(
            firstReplicaPool,
            STARTUP_PROPERTY_TRANSACTION_RECONCILIATION_LOCK,
            async () => {
              throw new Error('simulated reconciliation failure');
            },
          ),
          /simulated reconciliation failure/,
        );

        let retryEntered = false;
        await withPostgresAdvisoryTransactionLock(
          secondReplicaPool,
          STARTUP_PROPERTY_TRANSACTION_RECONCILIATION_LOCK,
          async () => {
            retryEntered = true;
          },
        );
        assert.equal(retryEntered, true);
      });

      await t.test('an exited lock owner releases the lock to a waiting replica', async () => {
        const workerScript = [
          "const { Pool } = require('pg');",
          "const { STARTUP_PROPERTY_TRANSACTION_RECONCILIATION_LOCK, withPostgresAdvisoryTransactionLock } = require('./postgres-advisory-lock');",
          "const pool = new Pool({ connectionString: process.env.POSTGRES_TEST_DATABASE_URL, max: 1 });",
          'withPostgresAdvisoryTransactionLock(pool, STARTUP_PROPERTY_TRANSACTION_RECONCILIATION_LOCK, async () => {',
          "  process.stdout.write('LOCK_HELD\\n');",
          '  await new Promise(() => {});',
          '}).finally(() => pool.end());',
        ].join('\n');
        const worker = spawn(
          process.execPath,
          ['-r', 'ts-node/register', '-e', workerScript],
          {
            cwd: path.resolve(__dirname, '..'),
            env: { ...process.env, POSTGRES_TEST_DATABASE_URL: databaseUrl },
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsHide: true,
          },
        );
        let retryEntered = false;
        let retry: Promise<void> | undefined;

        try {
          await waitForChildOutput(worker, 'LOCK_HELD');
          retry = withPostgresAdvisoryTransactionLock(
            secondReplicaPool,
            STARTUP_PROPERTY_TRANSACTION_RECONCILIATION_LOCK,
            async () => {
              retryEntered = true;
            },
          );
          await waitForAdvisoryLockWaiter(observerPool);
          assert.equal(retryEntered, false);
          const workerExit = waitForChildExit(worker);
          worker.kill();
          await workerExit;
          await retry;
          assert.equal(retryEntered, true);
        } finally {
          if (worker.exitCode === null && worker.signalCode === null) {
            worker.kill();
            await waitForChildExit(worker).catch(() => undefined);
          }
          await retry?.catch(() => undefined);
        }
      });

      await t.test('connection failure prevents uncoordinated reconciliation', async () => {
        const unavailableDatabaseUrl = new URL(databaseUrl);
        unavailableDatabaseUrl.pathname = '/propertyproof_advisory_lock_missing';
        const unavailablePool = new Pool({
          connectionString: unavailableDatabaseUrl.toString(),
          connectionTimeoutMillis: 1_000,
          max: 1,
        });
        let dispatched = false;
        try {
          await assert.rejects(
            withPostgresAdvisoryTransactionLock(
              unavailablePool,
              STARTUP_PROPERTY_TRANSACTION_RECONCILIATION_LOCK,
              async () => {
                dispatched = true;
              },
            ),
          );
          assert.equal(dispatched, false);
        } finally {
          await unavailablePool.end();
        }
      });
    } finally {
      await Promise.all([
        firstReplicaPool.end(),
        secondReplicaPool.end(),
        observerPool.end(),
      ]);
    }
  },
);

async function waitForAdvisoryLockWaiter(pool: Pool): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const result = await pool.query<{ waiter_count: number }>(`
      SELECT count(*)::int AS waiter_count
        FROM pg_locks
       WHERE locktype = 'advisory'
         AND granted = false
    `);
    if (result.rows[0]?.waiter_count > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail('timed out waiting for a PostgreSQL advisory lock waiter');
}

function waitForChildOutput(child: ChildProcess, expected: string): Promise<void> {
  return new Promise((resolve, reject) => {
    let output = '';
    const timeout = setTimeout(() => {
      finish(new Error('timed out waiting for the PostgreSQL lock owner'));
    }, 10_000);
    const finish = (error?: Error) => {
      clearTimeout(timeout);
      if (error) reject(error);
      else resolve();
    };
    child.stdout?.on('data', (chunk: Buffer) => {
      output += chunk.toString();
      if (output.includes(expected)) finish();
    });
    child.once('error', finish);
    child.once('exit', () => {
      if (!output.includes(expected)) {
        finish(new Error('lock owner exited before acquiring the PostgreSQL lock'));
      }
    });
  });
}

function waitForChildExit(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      reject(new Error('timed out waiting for lock owner process exit'));
    }, 10_000);
    child.once('exit', () => {
      clearTimeout(timeout);
      resolve();
    });
    child.once('error', (error) => {
      clearTimeout(timeout);
      reject(error);
    });
  });
}
