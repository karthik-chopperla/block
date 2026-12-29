import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { RateLimitedJsonRpcProvider } from '../rate-limited-json-rpc-provider';

test('configured role RPC provider rejects a stalled request without network-detection retries', {
  timeout: 3_000,
}, async () => {
  const server = createServer(() => {});
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');

  const provider = new RateLimitedJsonRpcProvider(
    `http://127.0.0.1:${address.port}`,
    2_000,
    undefined,
    11_155_111n,
    50,
  );
  try {
    const outcome = await Promise.race([
      provider.send('eth_chainId', []).then(
        () => 'resolved',
        () => 'rejected',
      ),
      new Promise<'stalled'>((resolve) => setTimeout(() => resolve('stalled'), 500)),
    ]);
    assert.equal(outcome, 'rejected');
  } finally {
    provider.destroy();
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeAllConnections();
    await closed;
  }
});
