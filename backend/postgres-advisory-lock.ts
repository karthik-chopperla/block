import { Pool, PoolClient } from 'pg';
import type { StartupStage, StartupStageRunner } from './startup-diagnostics';

export const STARTUP_PROPERTY_TRANSACTION_RECONCILIATION_LOCK =
  'property_transaction_startup_reconciliation';

export async function withPostgresAdvisoryTransactionLock<T>(
  pool: Pick<Pool, 'connect'>,
  lockName: string,
  operation: (client: PoolClient) => Promise<T>,
  runStage?: StartupStageRunner,
): Promise<T> {
  const stage = runStage
    ?? (async <R>(_name: StartupStage, work: () => Promise<R>) => work());
  const client = await stage('postgres.pool.connect', () => pool.connect());
  let transactionStarted = false;
  let lockAcquired = false;
  let releaseError: Error | undefined;

  try {
    await stage('postgres.transaction.begin', () => client.query('BEGIN'));
    transactionStarted = true;
    await stage(
      'postgres.advisory-lock.acquire',
      () => client.query(
        'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        [lockName],
      ),
    );
    lockAcquired = true;

    const result = await operation(client);
    await stage('postgres.transaction.commit', () => client.query('COMMIT'));
    transactionStarted = false;
    return result;
  } catch (error) {
    if (transactionStarted) {
      try {
        await client.query('ROLLBACK');
        transactionStarted = false;
      } catch {
        releaseError = new Error('PostgreSQL advisory lock transaction rollback failed');
      }
    }
    if (!lockAcquired && !releaseError) {
      releaseError = new Error('PostgreSQL advisory lock acquisition failed');
    }
    throw error;
  } finally {
    client.release(releaseError);
  }
}
