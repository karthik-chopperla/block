import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_RPC_CU_PER_SECOND_BUDGET,
  DEFAULT_RPC_MONTHLY_CU_BUDGET,
  estimateRpcRequestCharge,
  parseRpcQuotaConfig,
  reserveRpcQuota,
  RpcQuotaLimitError,
  runWithRpcSynchronization,
} from '../rpc-quota';

test('Alchemy methods are charged by monthly and throughput compute-unit costs', async () => {
  assert.deepEqual(estimateRpcRequestCharge(['eth_chainId']), {
    monthlyCu: 0,
    throughputCu: 20,
    synchronization: false,
  });
  assert.deepEqual(estimateRpcRequestCharge(['eth_getLogs']), {
    monthlyCu: 240,
    throughputCu: 240,
    synchronization: true,
  });
  assert.deepEqual(estimateRpcRequestCharge(['eth_blockNumber', 'eth_getCode', 'eth_call']), {
    monthlyCu: 224,
    throughputCu: 224,
    synchronization: false,
  });
  await runWithRpcSynchronization(async () => {
    assert.equal(
      estimateRpcRequestCharge(['eth_getCode']).synchronization,
      true,
    );
  });
  assert.throws(
    () => estimateRpcRequestCharge(['eth_unknownMethod']),
    /unsupported RPC method/,
  );
});

test('configurable backend budgets are capped below the published Free limits', () => {
  assert.deepEqual(parseRpcQuotaConfig({}), {
    monthlyCu: DEFAULT_RPC_MONTHLY_CU_BUDGET,
    cuPerSecond: DEFAULT_RPC_CU_PER_SECOND_BUDGET,
  });
  assert.throws(
    () => parseRpcQuotaConfig({ RPC_MONTHLY_CU_BUDGET: '30000001' }),
    /RPC_MONTHLY_CU_BUDGET/,
  );
  assert.throws(
    () => parseRpcQuotaConfig({ RPC_CU_PER_SECOND_BUDGET: '31' }),
    /RPC_CU_PER_SECOND_BUDGET/,
  );
});

test('throughput reservation waits for the configured CU bucket to refill', () => {
  const config = { monthlyCu: 300, cuPerSecond: 24 };
  const charge = estimateRpcRequestCharge(['eth_getLogs']);
  const reservation = reserveRpcQuota({
    monthStart: '2026-12-01',
    currentMonthStart: '2026-12-01',
    monthlyReservedCu: 0,
    throughputTokens: 0,
    elapsedMs: 0,
  }, charge, config);

  assert.equal(reservation.waitMs, 10_000);
  assert.equal(reservation.throughputTokens, 0);
});

test('monthly reservations enforce the cap and synchronization resumes in the next month', () => {
  const config = { monthlyCu: DEFAULT_RPC_MONTHLY_CU_BUDGET, cuPerSecond: 30 };
  const syncCharge = estimateRpcRequestCharge(['eth_getLogs']);
  const pauseAt = Math.floor(config.monthlyCu * 0.8);
  assert.throws(() => reserveRpcQuota({
    monthStart: '2026-12-01',
    currentMonthStart: '2026-12-01',
    monthlyReservedCu: pauseAt - 100,
    throughputTokens: 300,
    elapsedMs: 0,
  }, syncCharge, config), (error: unknown) =>
    error instanceof RpcQuotaLimitError && error.limit === 'synchronization-paused');

  const nextMonth = reserveRpcQuota({
    monthStart: '2026-12-01',
    currentMonthStart: '2027-01-01',
    monthlyReservedCu: config.monthlyCu,
    throughputTokens: 300,
    elapsedMs: 0,
  }, syncCharge, config);
  assert.equal(nextMonth.monthlyReservedCu, syncCharge.monthlyCu);

  assert.throws(() => reserveRpcQuota({
    monthStart: '2027-01-01',
    currentMonthStart: '2027-01-01',
    monthlyReservedCu: config.monthlyCu - 50,
    throughputTokens: 300,
    elapsedMs: 0,
  }, estimateRpcRequestCharge(['eth_call']), config), (error: unknown) =>
    error instanceof RpcQuotaLimitError && error.limit === 'monthly');
});
