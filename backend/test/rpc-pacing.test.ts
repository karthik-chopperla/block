import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  calculateRpcRetryDelayMs,
  isRpcRateLimitResponse,
  parseRetryAfterMs,
  RpcRequestScheduler,
} from '../rpc-pacing';
import {
  calculateRpcRetryDelayMs as calculateFrontendRetryDelayMs,
  parseRetryAfterMs as parseFrontendRetryAfterMs,
  RpcRequestScheduler as FrontendRpcRequestScheduler,
} from '../../frontend/src/app/services/rpc-pacing';

test('scheduler serializes overlapping requests and maintains the configured minimum interval', async () => {
  let now = 0;
  const starts: number[] = [];
  const scheduler = new RpcRequestScheduler(
    2_000,
    () => now,
    async (milliseconds) => {
      now += milliseconds;
    },
  );
  await Promise.all([1, 2, 3].map(() => scheduler.run(async () => {
    starts.push(now);
    await Promise.resolve();
  })));
  assert.deepEqual(starts, [0, 2_000, 4_000]);
  assert.throws(() => new RpcRequestScheduler(1), /RPC pacing interval/);
});

test('rate-limit retries use exponential jitter, honor Retry-After seconds and HTTP dates', () => {
  assert.equal(calculateRpcRetryDelayMs(null, 2_000, 0, () => 1), 2_000);
  assert.equal(calculateRpcRetryDelayMs(null, 2_000, 2, () => 0.5), 5_000);
  assert.equal(calculateRpcRetryDelayMs(12_000, 2_000, 0, () => 0), 12_000);
  assert.equal(parseRetryAfterMs('3', 0), 3_000);
  assert.equal(parseRetryAfterMs('Thu, 01 Jan 1970 00:00:05 GMT', 0), 5_000);
  assert.equal(parseRetryAfterMs('not-a-date', 0), null);
  assert.equal(calculateFrontendRetryDelayMs(12_000, 2_000, 0, () => 0), 12_000);
  assert.equal(parseFrontendRetryAfterMs('3', 0), 3_000);
});

test('provider rate-limit JSON errors are recognized without classifying unrelated errors', () => {
  assert.equal(isRpcRateLimitResponse(200, {
    error: { code: -32005, message: 'request limit exceeded' },
  }), true);
  assert.equal(isRpcRateLimitResponse(200, {
    error: { code: 429, message: 'capacity exceeded' },
  }), true);
  assert.equal(isRpcRateLimitResponse(200, {
    error: { code: -32000, message: 'execution reverted' },
  }), false);
  assert.equal(isRpcRateLimitResponse(429, null), true);
});

test('frontend RPC scheduler enforces the same serialized minimum interval', async () => {
  let now = 0;
  const starts: number[] = [];
  const scheduler = new FrontendRpcRequestScheduler(
    2_000,
    () => now,
    async (milliseconds) => {
      now += milliseconds;
    },
  );
  await Promise.all([1, 2].map(() => scheduler.run(async () => {
    starts.push(now);
    await Promise.resolve();
  })));
  assert.deepEqual(starts, [0, 2_000]);
});
