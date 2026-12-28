import { Pool, PoolClient } from 'pg';

export const STARTUP_PROPERTY_TRANSACTION_RECONCILIATION_LOCK =
  'property_transaction_startup_reconciliation';

export async function withPostgresAdvisoryTransactionLock<T>(
  pool: Pick<Pool, 'connect'>,
  lockName: string,
  operation: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  let transactionStarted = false;
  let lockAcquired = false;
  let releaseError: Error | undefined;

  try {
    await client.query('BEGIN');
    transactionStarted = true;
    await client.query(
      'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
      [lockName],
    );
    lockAcquired = true;

    const result = await operation(client);
    await client.query('COMMIT');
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
