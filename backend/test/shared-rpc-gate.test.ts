import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Pool } from 'pg';
import {
  DEFAULT_RPC_CU_PER_SECOND_BUDGET,
  DEFAULT_RPC_MONTHLY_CU_BUDGET,
  estimateRpcRequestCharge,
  RpcQuotaLimitError,
  RpcQuotaConfig,
} from '../rpc-quota';
import { runWithPostgresRpcGate } from '../shared-rpc-gate';

interface FakeQuotaState {
  monthStart: string;
  monthlyReservedCu: number;
  monthlyBudgetCu: number;
  cuPerSecondBudget: number;
  throughputTokens: number;
  updatedAt: number;
}

class SharedPostgresMock {
  now = Date.UTC(2026, 11, 27);
  state: FakeQuotaState | null = null;
  failAdvisoryLock = false;
  loseAdvisoryLockOnUnlock = false;
  private lockTail: Promise<void> = Promise.resolve();

  asPool(): Pick<Pool, 'connect'> {
    return { connect: () => this.connect() } as unknown as Pick<Pool, 'connect'>;
  }

  private async connect() {
    let releaseClientLock: (() => void) | null = null;
    return {
      query: async (sql: string, values?: unknown[]) => {
        if (sql.includes('pg_advisory_unlock')) {
          releaseClientLock?.();
          releaseClientLock = null;
          return { rows: [{ unlocked: !this.loseAdvisoryLockOnUnlock }] };
        }
        if (sql.includes('pg_advisory_lock')) {
          if (this.failAdvisoryLock) throw new Error('database connection failed');
          const previous = this.lockTail;
          this.lockTail = new Promise<void>((resolve) => {
            releaseClientLock = resolve;
          });
          await previous;
          return { rows: [] };
        }
        if (sql.includes('pg_sleep')) {
          this.now += Number(values?.[0]) * 1_000;
          return { rows: [] };
        }
        if (sql.includes('INSERT INTO backend_rpc_quota_usage')) {
          if (!this.state) {
            this.state = {
              monthStart: this.currentMonthStart(),
              monthlyReservedCu: 0,
              monthlyBudgetCu: Number(values?.[0]),
              cuPerSecondBudget: Number(values?.[1]),
              throughputTokens: Number(values?.[2]),
              updatedAt: this.now,
            };
          }
          return { rows: [] };
        }
        if (sql.includes('FROM backend_rpc_quota_usage')) {
          if (!this.state) throw new Error('quota row has not been initialized');
          return {
            rows: [{
              month_start: this.state.monthStart,
              monthly_reserved_cu: String(this.state.monthlyReservedCu),
              monthly_budget_cu: String(this.state.monthlyBudgetCu),
              cu_per_second_budget: String(this.state.cuPerSecondBudget),
              throughput_tokens: String(this.state.throughputTokens),
              elapsed_ms: String(Math.max(0, this.now - this.state.updatedAt)),
              current_month_start: this.currentMonthStart(),
            }],
          };
        }
        if (sql.includes('UPDATE backend_rpc_quota_usage')) {
          if (!this.state) throw new Error('quota row has not been initialized');
          this.state = {
            monthStart: String(values?.[0]),
            monthlyReservedCu: Number(values?.[1]),
            throughputTokens: Number(values?.[2]),
            monthlyBudgetCu: Number(values?.[3]),
            cuPerSecondBudget: Number(values?.[4]),
            updatedAt: this.now,
          };
          return { rows: [] };
        }
        throw new Error('unexpected PostgreSQL query in shared gate test');
      },
      release: (_error?: Error) => undefined,
    };
  }

  private currentMonthStart(): string {
    const date = new Date(this.now);
    return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}-01`;
  }
}

const defaultBudget: RpcQuotaConfig = {
  monthlyCu: DEFAULT_RPC_MONTHLY_CU_BUDGET,
  cuPerSecond: DEFAULT_RPC_CU_PER_SECOND_BUDGET,
};

test('shared PostgreSQL gate serializes and accounts CU across separate replicas', async () => {
  const postgres = new SharedPostgresMock();
  const startedAt: number[] = [];
  const charge = estimateRpcRequestCharge(['eth_call']);

  await Promise.all([
    runWithPostgresRpcGate(postgres.asPool(), 2_000, defaultBudget, charge, async () => {
      startedAt.push(postgres.now);
    }),
    runWithPostgresRpcGate(postgres.asPool(), 2_000, defaultBudget, charge, async () => {
      startedAt.push(postgres.now);
    }),
  ]);

  assert.deepEqual(startedAt, [postgres.now - 2_000, postgres.now]);
  assert.equal(postgres.state?.monthlyReservedCu, charge.monthlyCu * 2);
  assert.ok(postgres.state!.throughputTokens < 300);
});

test('shared monthly budget rejects a request before dispatching it', async () => {
  const postgres = new SharedPostgresMock();
  const budget = { monthlyCu: 300, cuPerSecond: 30 };
  const charge = estimateRpcRequestCharge(['eth_call']);
  let dispatches = 0;

  await runWithPostgresRpcGate(postgres.asPool(), 0, budget, charge, async () => {
    dispatches += 1;
  });
  await runWithPostgresRpcGate(postgres.asPool(), 0, budget, charge, async () => {
    dispatches += 1;
  });
  await assert.rejects(
    runWithPostgresRpcGate(postgres.asPool(), 0, budget, charge, async () => {
      dispatches += 1;
    }),
    (error: unknown) => error instanceof RpcQuotaLimitError && error.limit === 'monthly',
  );

  assert.equal(dispatches, 2);
  assert.equal(postgres.state?.monthlyReservedCu, 208);
});

test('replicas with different monthly budget settings fail closed', async () => {
  const postgres = new SharedPostgresMock();
  const charge = estimateRpcRequestCharge(['eth_blockNumber']);
  let dispatched = false;

  await runWithPostgresRpcGate(postgres.asPool(), 0, defaultBudget, charge, async () => undefined);
  await assert.rejects(
    runWithPostgresRpcGate(
      postgres.asPool(),
      0,
      { ...defaultBudget, cuPerSecond: DEFAULT_RPC_CU_PER_SECOND_BUDGET - 1 },
      charge,
      async () => {
        dispatched = true;
      },
    ),
    /shared RPC coordination unavailable/,
  );
  assert.equal(dispatched, false);
});

test('shared throughput budget waits for aggregate CU capacity before dispatch', async () => {
  const postgres = new SharedPostgresMock();
  postgres.state = {
    monthStart: '2026-12-01',
    monthlyReservedCu: 0,
    monthlyBudgetCu: 300,
    cuPerSecondBudget: 24,
    throughputTokens: 0,
    updatedAt: postgres.now,
  };
  const budget = { monthlyCu: 300, cuPerSecond: 24 };
  let startedAt = -1;

  await runWithPostgresRpcGate(
    postgres.asPool(),
    0,
    budget,
    estimateRpcRequestCharge(['eth_getLogs']),
    async () => {
      startedAt = postgres.now;
    },
  );

  assert.equal(startedAt - Date.UTC(2026, 11, 27), 10_000);
  assert.equal(postgres.state?.throughputTokens, 0);
});

test('event synchronization pauses near the monthly budget and recovers on UTC month rollover', async () => {
  const postgres = new SharedPostgresMock();
  const pauseAt = Math.floor(defaultBudget.monthlyCu * 0.8);
  postgres.state = {
    monthStart: '2026-12-01',
    monthlyReservedCu: pauseAt - 100,
    monthlyBudgetCu: defaultBudget.monthlyCu,
    cuPerSecondBudget: defaultBudget.cuPerSecond,
    throughputTokens: 300,
    updatedAt: postgres.now,
  };
  const charge = estimateRpcRequestCharge(['eth_getLogs']);
  let dispatches = 0;
  const dispatch = async () => {
    dispatches += 1;
  };

  await assert.rejects(
    runWithPostgresRpcGate(postgres.asPool(), 0, defaultBudget, charge, dispatch),
    (error: unknown) =>
      error instanceof RpcQuotaLimitError && error.limit === 'synchronization-paused',
  );
  postgres.now = Date.UTC(2027, 0, 1);
  await runWithPostgresRpcGate(postgres.asPool(), 0, defaultBudget, charge, dispatch);

  assert.equal(dispatches, 1);
  assert.equal(postgres.state?.monthStart, '2027-01-01');
  assert.equal(postgres.state?.monthlyReservedCu, charge.monthlyCu);
});

test('PostgreSQL coordination failure fails closed without dispatching RPC', async () => {
  const postgres = new SharedPostgresMock();
  postgres.failAdvisoryLock = true;
  let dispatched = false;

  await assert.rejects(
    runWithPostgresRpcGate(
      postgres.asPool(),
      0,
      defaultBudget,
      estimateRpcRequestCharge(['eth_blockNumber']),
      async () => {
        dispatched = true;
      },
    ),
    /shared RPC coordination unavailable/,
  );
  assert.equal(dispatched, false);
});

test('RPC error keeps its quota reservation and unlocks the shared gate', async () => {
  const postgres = new SharedPostgresMock();
  const charge = estimateRpcRequestCharge(['eth_getCode']);

  await assert.rejects(
    runWithPostgresRpcGate(postgres.asPool(), 0, defaultBudget, charge, async () => {
      throw new Error('RPC failed');
    }),
    /RPC failed/,
  );
  assert.equal(postgres.state?.monthlyReservedCu, charge.monthlyCu);
});

test('lost PostgreSQL coordination rejects an RPC result instead of returning success', async () => {
  const postgres = new SharedPostgresMock();
  postgres.loseAdvisoryLockOnUnlock = true;
  let dispatched = false;

  await assert.rejects(
    runWithPostgresRpcGate(
      postgres.asPool(),
      0,
      defaultBudget,
      estimateRpcRequestCharge(['eth_blockNumber']),
      async () => {
        dispatched = true;
        return 'RPC result';
      },
    ),
    /shared RPC coordination unavailable/,
  );
  assert.equal(dispatched, true);
});
