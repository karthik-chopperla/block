import fs from 'node:fs';
import path from 'node:path';
import { Pool } from 'pg';
import { withPostgresAdvisoryTransactionLock } from './postgres-advisory-lock';

export const STARTUP_DATABASE_MIGRATION_LOCK = 'propertyproof_startup_database_migrations';

const MIGRATIONS = [
  '001_round5_postgres.sql',
  '002_backend_rpc_quota.sql',
  '003_auth_challenges.sql',
];

export async function applyBackendMigrations(
  pool: Pick<Pool, 'connect'>,
  migrationsDirectory: string,
): Promise<void> {
  await withPostgresAdvisoryTransactionLock(
    pool,
    STARTUP_DATABASE_MIGRATION_LOCK,
    async (client) => {
      for (const migrationName of MIGRATIONS) {
        const migration = fs.readFileSync(
          path.join(migrationsDirectory, migrationName),
          'utf8',
        );
        await client.query(migration);
      }
    },
  );
}
