import { Pool, PoolClient } from 'pg';
import {
  reserveRpcQuota,
  RpcQuotaConfig,
  RpcQuotaLimitError,
  RpcRequestCharge,
  RpcQuotaSnapshot,
  RPC_MAX_REQUEST_THROUGHPUT_CU,
} from './rpc-quota';

interface RpcQuotaRow {
  month_start: string;
  monthly_reserved_cu: string;
  monthly_budget_cu: string;
  cu_per_second_budget: string;
  throughput_tokens: string;
  elapsed_ms: string;
  current_month_start: string;
}

const INSERT_QUOTA_ROW = `
  INSERT INTO backend_rpc_quota_usage
    (
      id, month_start, monthly_reserved_cu, monthly_budget_cu,
      cu_per_second_budget, throughput_tokens, throughput_updated_at
    )
  VALUES (
    1,
    date_trunc('month', clock_timestamp() AT TIME ZONE 'UTC')::date,
    0,
    $1,
    $2,
    $3,
    clock_timestamp()
  )
  ON CONFLICT (id) DO NOTHING
`;

const READ_QUOTA_ROW = `
  SELECT
    month_start::text AS month_start,
    monthly_reserved_cu::text AS monthly_reserved_cu,
    monthly_budget_cu::text AS monthly_budget_cu,
    cu_per_second_budget::text AS cu_per_second_budget,
    throughput_tokens::text AS throughput_tokens,
    GREATEST(
      0,
      EXTRACT(EPOCH FROM (clock_timestamp() - throughput_updated_at)) * 1000
    )::text AS elapsed_ms,
    to_char(
      date_trunc('month', clock_timestamp() AT TIME ZONE 'UTC'),
      'YYYY-MM-DD'
    ) AS current_month_start
  FROM backend_rpc_quota_usage
  WHERE id = 1
`;

export async function runWithPostgresRpcGate<T>(
  pool: Pick<Pool, 'connect'>,
  minimumIntervalMs: number,
  config: RpcQuotaConfig,
  charge: RpcRequestCharge,
  request: () => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  let lockAcquired = false;
  let connectionReleased = false;
  try {
    try {
      await client.query(
        `SELECT pg_advisory_lock(hashtext('propertyproof_shared_rpc_quota'))`,
      );
      lockAcquired = true;
      await client.query('SELECT pg_sleep($1)', [minimumIntervalMs / 1_000]);
      await reserveAggregateQuota(client, config, charge);
    } catch (error) {
      if (error instanceof RpcQuotaLimitError) throw error;
      client.release(new Error('shared RPC coordination unavailable'));
      connectionReleased = true;
      throw new Error('shared RPC coordination unavailable');
    }

    return await request();
  } finally {
    if (lockAcquired) {
      try {
        const result = await client.query(
          `SELECT pg_advisory_unlock(hashtext('propertyproof_shared_rpc_quota')) AS unlocked`,
        );
        if (result.rows[0]?.unlocked !== true) {
          throw new Error('shared RPC coordination lock was lost');
        }
      } catch {
        if (!connectionReleased) {
          client.release(new Error('shared RPC coordination lock was lost'));
          connectionReleased = true;
        }
        throw new Error('shared RPC coordination unavailable');
      }
    }
    if (!connectionReleased) client.release();
  }
}

async function reserveAggregateQuota(
  client: Pick<PoolClient, 'query'>,
  config: RpcQuotaConfig,
  charge: RpcRequestCharge,
): Promise<void> {
  const bucketCapacity = RPC_MAX_REQUEST_THROUGHPUT_CU;
  await client.query(INSERT_QUOTA_ROW, [
    config.monthlyCu,
    config.cuPerSecond,
    bucketCapacity,
  ]);

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const result = await client.query<RpcQuotaRow>(READ_QUOTA_ROW);
    const row = result.rows[0];
    if (!row) throw new Error('shared RPC quota state unavailable');
    const newBudgetPeriod = row.month_start !== row.current_month_start;
    if (
      !newBudgetPeriod
      && (
        Number(row.monthly_budget_cu) !== config.monthlyCu
        || Number(row.cu_per_second_budget) !== config.cuPerSecond
      )
    ) {
      throw new Error('backend RPC budget configuration differs across replicas');
    }

    const snapshot: RpcQuotaSnapshot = {
      monthStart: row.month_start,
      currentMonthStart: row.current_month_start,
      monthlyReservedCu: Number(row.monthly_reserved_cu),
      throughputTokens: Number(row.throughput_tokens),
      elapsedMs: Number(row.elapsed_ms),
    };
    const reservation = reserveRpcQuota(snapshot, charge, config);
    if (reservation.waitMs > 0) {
      await client.query('SELECT pg_sleep($1)', [reservation.waitMs / 1_000]);
      continue;
    }

    await client.query(
      `UPDATE backend_rpc_quota_usage
          SET month_start = $1::date,
              monthly_reserved_cu = $2,
              throughput_tokens = $3,
              monthly_budget_cu = $4,
              cu_per_second_budget = $5,
              throughput_updated_at = clock_timestamp()
        WHERE id = 1`,
      [
        reservation.monthStart,
        reservation.monthlyReservedCu,
        reservation.throughputTokens,
        config.monthlyCu,
        config.cuPerSecond,
      ],
    );
    return;
  }

  throw new Error('shared RPC quota reservation did not converge');
}
