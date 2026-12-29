import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { Pool, PoolClient } from 'pg';
import { applyBackendMigrations } from '../database-migrations';
import {
  createStartupStageRunner,
  formatStartupFailureDiagnostic,
  StartupStageEvent,
  StartupStageError,
} from '../startup-diagnostics';

test('successful pool connection stage records start and elapsed completion', async () => {
  const events: StartupStageEvent[] = [];
  const runStage = createStartupStageRunner((event) => events.push(event));
  const result = await runStage('postgres.pool.connect', async () => 'connected');

  assert.equal(result, 'connected');
  assert.deepEqual(events[0], {
    event: 'backend startup stage started',
    stage: 'postgres.pool.connect',
  });
  assert.equal(events[1].event, 'backend startup stage completed');
  assert.equal(events[1].stage, 'postgres.pool.connect');
  assert.ok(events[1].event === 'backend startup stage completed' && events[1].elapsedMs >= 0);
});

test('connection timeout is identified and raw error text is omitted', async () => {
  const runStage = createStartupStageRunner(() => undefined);
  let failure: unknown;
  try {
    await runStage('postgres.pool.connect', async () => {
      throw new Error('Connection terminated due to connection timeout');
    });
  } catch (error) {
    failure = error;
  }

  assert.ok(failure instanceof StartupStageError);
  const diagnostic = formatStartupFailureDiagnostic(failure);
  assert.equal(diagnostic.stage, 'postgres.pool.connect');
  assert.equal(diagnostic.category, 'connection-timeout');
  assert.equal(diagnostic.errorName, 'Error');
  assert.deepEqual(diagnostic.errorCodes, []);
  assert.doesNotMatch(JSON.stringify(diagnostic), /Connection terminated/);
});

test('startup diagnostics collect only allow-listed codes from nested causes', () => {
  const nested = Object.assign(new Error('nested network error'), { code: '08006' });
  const failure = Object.assign(new Error('TLS failure'), {
    code: 'ERR_TLS_CERT_ALTNAME_INVALID',
    cause: Object.assign(nested, {
      cause: Object.assign(new Error('socket timeout'), { code: 'ETIMEDOUT' }),
    }),
  });
  const diagnostic = formatStartupFailureDiagnostic(
    new StartupStageError('postgres.pool.connect', 12, failure),
  );

  assert.equal(diagnostic.category, 'tls-error');
  assert.deepEqual(diagnostic.errorCodes, [
    { depth: 0, code: 'ERR_TLS_CERT_ALTNAME_INVALID' },
    { depth: 1, code: '08006' },
    { depth: 2, code: 'ETIMEDOUT' },
  ]);
});

test('successful startup migrations report initialization, connection, lock, queries, and commit', async () => {
  const events: StartupStageEvent[] = [];
  const runStage = createStartupStageRunner((event) => events.push(event));
  const calls: string[] = [];
  const client = {
    async query(sql: string) {
      calls.push(sql);
      return { rows: [] };
    },
    release() {},
  } as unknown as PoolClient;
  const pool = {
    connect: async () => client,
  } as Pick<Pool, 'connect'>;

  await applyBackendMigrations(pool, path.join(__dirname, '..', 'migrations'), runStage);

  const completedStages = events
    .filter((event) => event.event === 'backend startup stage completed')
    .map((event) => event.stage);
  assert.deepEqual(completedStages, [
    'postgres.migrations.initialize',
    'postgres.pool.connect',
    'postgres.transaction.begin',
    'postgres.advisory-lock.acquire',
    'postgres.migration.001_round5_postgres.sql',
    'postgres.migration.002_backend_rpc_quota.sql',
    'postgres.migration.003_auth_challenges.sql',
    'postgres.transaction.commit',
    'postgres.migrations.apply',
  ]);
  assert.ok(calls.includes('BEGIN'));
  assert.ok(calls.some((sql) => sql.includes('pg_advisory_xact_lock')));
  assert.ok(calls.includes('COMMIT'));
});

test('migration query failures report the exact stage and safe database code', async () => {
  const events: StartupStageEvent[] = [];
  const runStage = createStartupStageRunner((event) => events.push(event));
  const failure = Object.assign(
    new Error('permission denied for SQL value wallet-secret'),
    { code: '42501' },
  );
  const calls: string[] = [];
  const client = {
    async query(sql: string) {
      calls.push(sql);
      if (sql.includes('CREATE TABLE')) throw failure;
      return { rows: [] };
    },
    release() {},
  } as unknown as PoolClient;
  const pool = {
    connect: async () => client,
  } as Pick<Pool, 'connect'>;

  let startupFailure: unknown;
  try {
    await applyBackendMigrations(
      pool,
      path.join(__dirname, '..', 'migrations'),
      runStage,
    );
  } catch (error) {
    startupFailure = error;
  }

  assert.ok(startupFailure instanceof StartupStageError);
  const diagnostic = formatStartupFailureDiagnostic(startupFailure);
  assert.equal(diagnostic.stage, 'postgres.migration.001_round5_postgres.sql');
  assert.equal(diagnostic.category, 'database-error');
  assert.deepEqual(diagnostic.errorCodes, [{ depth: 0, code: '42501' }]);
  assert.ok(calls.includes('ROLLBACK'));
  assert.doesNotMatch(JSON.stringify(diagnostic), /wallet-secret|permission denied/);
  assert.ok(events.some((event) =>
    event.event === 'backend startup stage completed'
    && event.stage === 'postgres.pool.connect',
  ));
});

test('listener startup failures are categorized and sanitize URLs, credentials, SQL values, and tokens', async () => {
  const runStage = createStartupStageRunner(() => undefined);
  const rawDetails = [
    'postgresql://db-user:db-password@database.example.test/app',
    'password=db-password',
    'sql-value=wallet-private-value',
    'session-token=session-private-value',
  ].join(' ');
  let failure: unknown;
  try {
    await runStage('http.listener.start', async () => {
      throw Object.assign(new Error(rawDetails), { code: 'EADDRINUSE' });
    });
  } catch (error) {
    failure = error;
  }

  const diagnostic = formatStartupFailureDiagnostic(failure);
  assert.equal(diagnostic.stage, 'http.listener.start');
  assert.equal(diagnostic.category, 'listener-address-in-use');
  assert.deepEqual(diagnostic.errorCodes, [{ depth: 0, code: 'EADDRINUSE' }]);
  const serialized = JSON.stringify(diagnostic);
  assert.doesNotMatch(
    serialized,
    /postgresql:\/\/|db-password|wallet-private-value|session-private-value|sql-value/,
  );
});
