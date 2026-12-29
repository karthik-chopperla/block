import fs from 'node:fs';
import path from 'node:path';
import { Pool } from 'pg';
import { withPostgresAdvisoryTransactionLock } from './postgres-advisory-lock';
import { runStartupStage } from './startup-diagnostics';
import type { StartupStageRunner } from './startup-diagnostics';

export const STARTUP_DATABASE_MIGRATION_LOCK = 'propertyproof_startup_database_migrations';

const MIGRATIONS = [
  {
    name: '001_round5_postgres.sql',
    stage: 'postgres.migration.001_round5_postgres.sql',
  },
  {
    name: '002_backend_rpc_quota.sql',
    stage: 'postgres.migration.002_backend_rpc_quota.sql',
  },
  {
    name: '003_auth_challenges.sql',
    stage: 'postgres.migration.003_auth_challenges.sql',
  },
] as const;

export async function applyBackendMigrations(
  pool: Pick<Pool, 'connect'>,
  migrationsDirectory: string,
  runStage: StartupStageRunner = runStartupStage,
): Promise<void> {
  const migrations = await runStage('postgres.migrations.initialize', async () =>
    MIGRATIONS.map((migrationName) => ({
      name: migrationName.name,
      stage: migrationName.stage,
      sql: fs.readFileSync(path.join(migrationsDirectory, migrationName.name), 'utf8'),
    })),
  );
  await runStage(
    'postgres.migrations.apply',
    () => withPostgresAdvisoryTransactionLock(
      pool,
      STARTUP_DATABASE_MIGRATION_LOCK,
      async (client) => {
        for (const migration of migrations) {
          await runStage(migration.stage, () => client.query(migration.sql));
        }
      },
      runStage,
    ),
  );
}
