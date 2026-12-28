const { spawnSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { Pool } = require('pg');
const path = require('node:path');

const configuredUrl = process.env.POSTGRES_TEST_DATABASE_URL;
if (!configuredUrl) throw new Error('POSTGRES_TEST_DATABASE_URL must target the local test database');

const configuredPort = process.env.POSTGRES_TEST_PORT || '5433';
const testPort = Number(configuredPort);
if (!Number.isInteger(testPort) || testPort < 1 || testPort > 65535) {
  throw new Error('POSTGRES_TEST_PORT must be a valid TCP port');
}

const baseUrl = new URL(configuredUrl);
if (
  !['postgres:', 'postgresql:'].includes(baseUrl.protocol)
  || baseUrl.hostname !== '127.0.0.1'
  || baseUrl.port !== String(testPort)
  || decodeURIComponent(baseUrl.pathname.slice(1)) !== 'propertyproof_test'
) {
  throw new Error(`Refusing PostgreSQL integration tests outside 127.0.0.1:${testPort}/propertyproof_test`);
}

const schema = `pp_acceptance_${randomUUID().replace(/-/g, '')}`;
const pool = new Pool({ connectionString: configuredUrl, max: 1, connectionTimeoutMillis: 5000 });
let schemaCreated = false;
const backendRoot = path.resolve(__dirname, '..');
const testFiles = [
  'test/auth-challenges.integration.test.ts',
  'test/migration.integration.test.ts',
  'test/postgres-advisory-lock.integration.test.ts',
  'test/shared-rpc-gate.integration.test.ts',
  'test/postgres.integration.test.ts',
  'test/property-document-postgres.test.ts',
  'test/lawyer-workflow-postgres.test.ts',
  'test/workflows.integration.test.ts',
];

async function main() {
  const identity = await pool.query(
    'SELECT current_database() AS database, version() AS version',
  );
  if (identity.rows[0]?.database !== 'propertyproof_test') {
    throw new Error('Connected database identity does not match the isolated test database');
  }
  if (!/^PostgreSQL 17\.12\b/.test(String(identity.rows[0]?.version ?? ''))) {
    throw new Error('Expected the local PostgreSQL 17.12 test server');
  }

  await pool.query(`CREATE SCHEMA "${schema}"`);
  schemaCreated = true;
  const testUrl = new URL(configuredUrl);
  testUrl.searchParams.set('options', `-csearch_path=${schema}`);
  const childEnv = {
    ...process.env,
    POSTGRES_TEST_DATABASE_URL: testUrl.toString(),
    DATABASE_URL: '',
    NODE_ENV: 'test',
    RPC_URL: 'http://127.0.0.1:1',
  };
  console.log(`Verified ${identity.rows[0].version}`);
  console.log(`Database: propertyproof_test via 127.0.0.1:${testPort}; isolated schema: ${schema}`);

  const result = spawnSync(process.execPath, [
    '--test',
    '--test-concurrency=1',
    '--test-force-exit',
    '-r',
    'ts-node/register',
    ...testFiles,
  ], {
    cwd: backendRoot,
    env: childEnv,
    stdio: 'inherit',
    windowsHide: true,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exitCode = result.status ?? 1;
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : 'PostgreSQL integration run failed');
    process.exitCode = 1;
  })
  .finally(async () => {
    try {
      if (schemaCreated) {
        await pool.query(`DROP SCHEMA "${schema}" CASCADE`);
        console.log(`Removed isolated test schema ${schema}`);
      }
    } finally {
      await pool.end();
    }
  });
