import { AsyncLocalStorage } from 'node:async_hooks';

export const ALCHEMY_FREE_MONTHLY_CU_LIMIT = 30_000_000;
export const ALCHEMY_FREE_THROUGHPUT_CU_PER_SECOND = 300;
export const RPC_MAX_ATTEMPTS = 4;
export const RPC_MAX_REQUEST_THROUGHPUT_CU = 60 * RPC_MAX_ATTEMPTS;

export const DEFAULT_RPC_MONTHLY_CU_BUDGET = 24_000_000;
export const DEFAULT_RPC_CU_PER_SECOND_BUDGET = 30;
export const MIN_RPC_CU_PER_SECOND_BUDGET = 24;
export const MAX_RPC_CU_PER_SECOND_BUDGET = 30;
export const RPC_SYNC_PAUSE_PERCENT = 80;

const RPC_METHOD_COSTS: Record<string, { cu: number; throughputCu?: number }> = {
  eth_chainId: { cu: 0, throughputCu: 5 },
  eth_blockNumber: { cu: 10 },
  eth_getLogs: { cu: 60 },
  eth_getCode: { cu: 20 },
  eth_call: { cu: 26 },
  eth_getBlockByNumber: { cu: 20 },
  eth_getTransactionReceipt: { cu: 20 },
};
const synchronizationContext = new AsyncLocalStorage<boolean>();

export interface RpcRequestCharge {
  monthlyCu: number;
  throughputCu: number;
  synchronization: boolean;
}

export interface RpcQuotaConfig {
  monthlyCu: number;
  cuPerSecond: number;
}

export interface RpcQuotaSnapshot {
  monthStart: string;
  currentMonthStart: string;
  monthlyReservedCu: number;
  throughputTokens: number;
  elapsedMs: number;
}

export interface RpcQuotaReservation {
  waitMs: number;
  monthStart: string;
  monthlyReservedCu: number;
  throughputTokens: number;
}

export class RpcQuotaLimitError extends Error {
  constructor(readonly limit: 'monthly' | 'synchronization-paused') {
    super(limit === 'monthly'
      ? 'backend RPC monthly compute-unit budget exhausted'
      : 'property synchronization paused by monthly RPC budget');
    this.name = 'RpcQuotaLimitError';
  }
}

export function runWithRpcSynchronization<T>(operation: () => Promise<T>): Promise<T> {
  return synchronizationContext.run(true, operation);
}

export function isRpcSynchronizationContext(): boolean {
  return synchronizationContext.getStore() === true;
}

export function parseRpcQuotaConfig(
  env: Record<string, string | undefined>,
): RpcQuotaConfig {
  const monthlyCu = env.RPC_MONTHLY_CU_BUDGET === undefined
    ? DEFAULT_RPC_MONTHLY_CU_BUDGET
    : Number(env.RPC_MONTHLY_CU_BUDGET);
  const cuPerSecond = env.RPC_CU_PER_SECOND_BUDGET === undefined
    ? DEFAULT_RPC_CU_PER_SECOND_BUDGET
    : Number(env.RPC_CU_PER_SECOND_BUDGET);
  if (
    !Number.isSafeInteger(monthlyCu)
    || monthlyCu < Math.ceil(RPC_MAX_REQUEST_THROUGHPUT_CU * 100 / RPC_SYNC_PAUSE_PERCENT)
    || monthlyCu > DEFAULT_RPC_MONTHLY_CU_BUDGET
  ) {
    throw new RangeError(
      `RPC_MONTHLY_CU_BUDGET must be between ${
        Math.ceil(RPC_MAX_REQUEST_THROUGHPUT_CU * 100 / RPC_SYNC_PAUSE_PERCENT)
      } and ${DEFAULT_RPC_MONTHLY_CU_BUDGET}`,
    );
  }
  if (
    !Number.isSafeInteger(cuPerSecond)
    || cuPerSecond < MIN_RPC_CU_PER_SECOND_BUDGET
    || cuPerSecond > MAX_RPC_CU_PER_SECOND_BUDGET
  ) {
    throw new RangeError(
      `RPC_CU_PER_SECOND_BUDGET must be between ${
        MIN_RPC_CU_PER_SECOND_BUDGET
      } and ${MAX_RPC_CU_PER_SECOND_BUDGET}`,
    );
  }

  return { monthlyCu, cuPerSecond };
}

export function estimateRpcRequestCharge(
  methods: readonly string[],
  synchronizationContextActive = isRpcSynchronizationContext(),
): RpcRequestCharge {
  if (methods.length === 0) {
    throw new RangeError('RPC quota requires at least one method');
  }

  let monthlyCu = 0;
  let throughputCu = 0;
  let synchronization = false;
  for (const method of methods) {
    const cost = RPC_METHOD_COSTS[method];
    if (!cost) throw new Error('unsupported RPC method for quota accounting');
    monthlyCu += cost.cu;
    throughputCu += cost.throughputCu ?? cost.cu;
    synchronization ||= synchronizationContextActive || method === 'eth_getLogs';
  }

  return {
    monthlyCu: monthlyCu * RPC_MAX_ATTEMPTS,
    throughputCu: throughputCu * RPC_MAX_ATTEMPTS,
    synchronization,
  };
}

export function reserveRpcQuota(
  snapshot: RpcQuotaSnapshot,
  charge: RpcRequestCharge,
  config: RpcQuotaConfig,
): RpcQuotaReservation {
  const monthStart = snapshot.currentMonthStart;
  const monthlyReservedCu = snapshot.monthStart === monthStart
    ? snapshot.monthlyReservedCu
    : 0;
  const nextMonthlyReservedCu = monthlyReservedCu + charge.monthlyCu;
  if (nextMonthlyReservedCu > config.monthlyCu) {
    throw new RpcQuotaLimitError('monthly');
  }

  const syncPauseAtCu = Math.floor(config.monthlyCu * RPC_SYNC_PAUSE_PERCENT / 100);
  if (
    charge.synchronization
    && (monthlyReservedCu >= syncPauseAtCu || nextMonthlyReservedCu > syncPauseAtCu)
  ) {
    throw new RpcQuotaLimitError('synchronization-paused');
  }

  const bucketCapacity = RPC_MAX_REQUEST_THROUGHPUT_CU;
  if (charge.throughputCu > bucketCapacity) {
    throw new RangeError('RPC request exceeds the aggregate throughput bucket capacity');
  }
  const refilledTokens = Math.min(
    bucketCapacity,
    Math.max(0, snapshot.throughputTokens)
      + Math.max(0, snapshot.elapsedMs) * config.cuPerSecond / 1_000,
  );
  const waitMs = Math.max(
    0,
    Math.ceil((charge.throughputCu - refilledTokens) * 1_000 / config.cuPerSecond),
  );

  return {
    waitMs,
    monthStart,
    monthlyReservedCu: nextMonthlyReservedCu,
    throughputTokens: Math.max(
      0,
      Math.min(
        bucketCapacity,
        refilledTokens + waitMs * config.cuPerSecond / 1_000 - charge.throughputCu,
      ),
    ),
  };
}
