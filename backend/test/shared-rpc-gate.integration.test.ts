import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { Pool } from 'pg';
import {
  estimateRpcRequestCharge,
  RpcQuotaConfig,
  RpcQuotaLimitError,
} from '../rpc-quota';
import { runWithPostgresRpcGate } from '../shared-rpc-gate';
import { assertPostgres17TestTarget, isolatedPostgresTestUrl } from './postgres-test-config';

const databaseUrl = isolatedPostgresTestUrl();
const quotaBudget: RpcQuotaConfig = { monthlyCu: 300, cuPerSecond: 30 };

test(
  'PostgreSQL quota migration and shared RPC gate enforce persistent replica-wide budgets',
  { skip: !databaseUrl },
  async (t) => {
    assert.ok(databaseUrl);
    const schemaAdminPool = new Pool({ connectionString: databaseUrl, max: 1 });
    const quotaSchema = `rpc_quota_${randomUUID().replace(/-/g, '')}`;
    const replicaUrl = new URL(databaseUrl);
    replicaUrl.searchParams.set('options', `-csearch_path=${quotaSchema}`);
    const firstReplicaPool = new Pool({ connectionString: replicaUrl.toString(), max: 1 });
    const secondReplicaPool = new Pool({ connectionString: replicaUrl.toString(), max: 1 });
    let quotaSchemaCreated = false;

    try {
      await assertPostgres17TestTarget(schemaAdminPool);
      await schemaAdminPool.query(`CREATE SCHEMA "${quotaSchema}"`);
      quotaSchemaCreated = true;
      await assertPostgres17TestTarget(firstReplicaPool);
      const baseMigration = readFileSync(
        path.join(__dirname, '..', 'migrations', '001_round5_postgres.sql'),
        'utf8',
      );
      const quotaMigration = readFileSync(
        path.join(__dirname, '..', 'migrations', '002_backend_rpc_quota.sql'),
        'utf8',
      );
      await firstReplicaPool.query(baseMigration);

      const migrationClient = await firstReplicaPool.connect();
      try {
        await migrationClient.query('BEGIN');
        await migrationClient.query(quotaMigration);
        await migrationClient.query('ROLLBACK');
        const rolledBackTable = await migrationClient.query<{ exists: boolean }>(
          `SELECT to_regclass(format('%I.%I', current_schema(), 'backend_rpc_quota_usage')) IS NOT NULL AS exists`,
        );
        assert.equal(rolledBackTable.rows[0].exists, false);

        await migrationClient.query(quotaMigration);
        await migrationClient.query(quotaMigration);
        const appliedTable = await migrationClient.query<{ exists: boolean }>(
          `SELECT to_regclass(format('%I.%I', current_schema(), 'backend_rpc_quota_usage')) IS NOT NULL AS exists`,
        );
        assert.equal(appliedTable.rows[0].exists, true);
      } finally {
        migrationClient.release();
      }

      await t.test('migration creates and reuses one initial UTC quota row', async () => {
        const charge = estimateRpcRequestCharge(['eth_blockNumber']);
        await runWithPostgresRpcGate(
          firstReplicaPool,
          0,
          quotaBudget,
          charge,
          async () => 'first dispatch',
        );
        await runWithPostgresRpcGate(
          secondReplicaPool,
          0,
          quotaBudget,
          charge,
          async () => 'second dispatch',
        );

        const state = await firstReplicaPool.query<{
          row_count: number;
          month_start: string;
          current_month_start: string;
          monthly_reserved_cu: string;
        }>(`
          SELECT count(*)::int AS row_count,
                 min(month_start)::text AS month_start,
                 date_trunc('month', clock_timestamp() AT TIME ZONE 'UTC')::date::text
                   AS current_month_start,
                 min(monthly_reserved_cu)::text AS monthly_reserved_cu
            FROM backend_rpc_quota_usage
        `);
        assert.equal(state.rows[0].row_count, 1);
        assert.equal(state.rows[0].month_start, state.rows[0].current_month_start);
        assert.equal(Number(state.rows[0].monthly_reserved_cu), charge.monthlyCu * 2);
      });

      await t.test('UTC month rollover resets reservations before the next dispatch', async () => {
        await firstReplicaPool.query(`
          UPDATE backend_rpc_quota_usage
             SET month_start = (
                   date_trunc('month', clock_timestamp() AT TIME ZONE 'UTC')
                   - INTERVAL '1 month'
                 )::date,
                 monthly_reserved_cu = monthly_budget_cu,
                 throughput_tokens = 240,
                 throughput_updated_at = clock_timestamp()
           WHERE id = 1
        `);
        const charge = estimateRpcRequestCharge(['eth_chainId']);
        await runWithPostgresRpcGate(
          secondReplicaPool,
          0,
          quotaBudget,
          charge,
          async () => 'rolled over dispatch',
        );

        const state = await firstReplicaPool.query<{
          month_start: string;
          current_month_start: string;
          monthly_reserved_cu: string;
        }>(`
          SELECT month_start::text AS month_start,
                 date_trunc('month', clock_timestamp() AT TIME ZONE 'UTC')::date::text
                   AS current_month_start,
                 monthly_reserved_cu::text AS monthly_reserved_cu
            FROM backend_rpc_quota_usage
           WHERE id = 1
        `);
        assert.equal(state.rows[0].month_start, state.rows[0].current_month_start);
        assert.equal(Number(state.rows[0].monthly_reserved_cu), charge.monthlyCu);
      });

      await t.test('concurrent replicas cannot exceed the shared monthly CU budget', async () => {
        await resetQuotaState(firstReplicaPool, quotaBudget, 0, 240);
        const charge = estimateRpcRequestCharge(['eth_call']);
        let dispatches = 0;
        const outcomes = await Promise.all(
          Array.from({ length: 4 }, (_, index) =>
            runWithPostgresRpcGate(
              index % 2 === 0 ? firstReplicaPool : secondReplicaPool,
              0,
              quotaBudget,
              charge,
              async () => {
                dispatches += 1;
              },
            ).then(
              () => ({ ok: true as const }),
              (error: unknown) => ({ ok: false as const, error }),
            ),
          ),
        );
        const state = await readQuotaState(firstReplicaPool);

        assert.equal(outcomes.filter((outcome) => outcome.ok).length, 2);
        for (const outcome of outcomes.filter((entry) => !entry.ok)) {
          assert.ok(outcome.error instanceof RpcQuotaLimitError);
          assert.equal(outcome.error.limit, 'monthly');
        }
        assert.equal(dispatches, 2);
        assert.equal(state.monthlyReservedCu, charge.monthlyCu * 2);
      });

      await t.test('independent replica connections share the throughput bucket', async () => {
        await resetQuotaState(firstReplicaPool, quotaBudget, 0, 0);
        const charge = estimateRpcRequestCharge(['eth_chainId']);
        const dispatchTimes: number[] = [];
        await Promise.all([
          runWithPostgresRpcGate(
            firstReplicaPool,
            0,
            quotaBudget,
            charge,
            async () => dispatchTimes.push(Date.now()),
          ),
          runWithPostgresRpcGate(
            secondReplicaPool,
            0,
            quotaBudget,
            charge,
            async () => dispatchTimes.push(Date.now()),
          ),
        ]);
        dispatchTimes.sort((left, right) => left - right);

        assert.equal(dispatchTimes.length, 2);
        assert.ok(
          dispatchTimes[1] - dispatchTimes[0] >= 500,
          'shared 30 CU/s throughput budget should serialize the two reservations',
        );
      });

      await t.test('replica budget mismatch fails closed before dispatch', async () => {
        await resetQuotaState(firstReplicaPool, quotaBudget, 0, 240);
        let dispatched = false;
        await assert.rejects(
          runWithPostgresRpcGate(
            secondReplicaPool,
            0,
            { ...quotaBudget, cuPerSecond: quotaBudget.cuPerSecond - 1 },
            estimateRpcRequestCharge(['eth_blockNumber']),
            async () => {
              dispatched = true;
            },
          ),
          /shared RPC coordination unavailable/,
        );
        assert.equal(dispatched, false);
      });

      await t.test('database connection failure prevents RPC dispatch', async () => {
        const unavailableDatabaseUrl = new URL(databaseUrl);
        unavailableDatabaseUrl.pathname = '/propertyproof_rpc_quota_missing';
        const unavailablePool = new Pool({
          connectionString: unavailableDatabaseUrl.toString(),
          connectionTimeoutMillis: 1_000,
          max: 1,
        });
        let dispatched = false;
        try {
          await assert.rejects(
            runWithPostgresRpcGate(
              unavailablePool,
              0,
              quotaBudget,
              estimateRpcRequestCharge(['eth_blockNumber']),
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

      await t.test('failed RPC rolls back the sync checkpoint but retains its quota reservation', async () => {
        await resetQuotaState(firstReplicaPool, quotaBudget, 0, 240);
        const checkpointClient = await firstReplicaPool.connect();
        try {
          await checkpointClient.query(`
            INSERT INTO property_sync_state (id, last_processed_block)
            VALUES (1, 100)
            ON CONFLICT (id) DO UPDATE SET last_processed_block = 100
          `);
          await checkpointClient.query('BEGIN');
          await checkpointClient.query(
            `SELECT pg_advisory_xact_lock(hashtext('property_event_sync'))`,
          );
          await checkpointClient.query(
            `UPDATE property_sync_state SET last_processed_block = 101 WHERE id = 1`,
          );

          await assert.rejects(
            runWithPostgresRpcGate(
              secondReplicaPool,
              0,
              quotaBudget,
              estimateRpcRequestCharge(['eth_blockNumber']),
              async () => {
                throw new Error('simulated provider failure');
              },
            ),
            /simulated provider failure/,
          );
          await checkpointClient.query('ROLLBACK');
        } catch (error) {
          await checkpointClient.query('ROLLBACK').catch(() => undefined);
          throw error;
        } finally {
          checkpointClient.release();
        }

        const checkpoint = await firstReplicaPool.query<{
          last_processed_block: string;
        }>(`SELECT last_processed_block::text FROM property_sync_state WHERE id = 1`);
        const quota = await readQuotaState(firstReplicaPool);
        assert.equal(Number(checkpoint.rows[0].last_processed_block), 100);
        assert.equal(
          quota.monthlyReservedCu,
          estimateRpcRequestCharge(['eth_blockNumber']).monthlyCu,
          'failed provider request remains reserved against the shared monthly budget',
        );
      });
    } finally {
      try {
        await Promise.all([firstReplicaPool.end(), secondReplicaPool.end()]);
      } finally {
        try {
          if (quotaSchemaCreated) {
            await schemaAdminPool.query(`DROP SCHEMA "${quotaSchema}" CASCADE`);
          }
        } finally {
          await schemaAdminPool.end();
        }
      }
    }
  },
);

async function resetQuotaState(
  pool: Pool,
  config: RpcQuotaConfig,
  monthlyReservedCu: number,
  throughputTokens: number,
): Promise<void> {
  await pool.query(
    `UPDATE backend_rpc_quota_usage
        SET month_start = date_trunc('month', clock_timestamp() AT TIME ZONE 'UTC')::date,
            monthly_reserved_cu = $1,
            monthly_budget_cu = $2,
            cu_per_second_budget = $3,
            throughput_tokens = $4,
            throughput_updated_at = clock_timestamp()
      WHERE id = 1`,
    [monthlyReservedCu, config.monthlyCu, config.cuPerSecond, throughputTokens],
  );
}

async function readQuotaState(pool: Pool): Promise<{ monthlyReservedCu: number }> {
  const result = await pool.query<{ monthly_reserved_cu: string }>(
    `SELECT monthly_reserved_cu::text FROM backend_rpc_quota_usage WHERE id = 1`,
  );
  assert.equal(result.rowCount, 1);
  return { monthlyReservedCu: Number(result.rows[0].monthly_reserved_cu) };
}
