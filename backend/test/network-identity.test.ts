import { test } from 'node:test';
import assert from 'node:assert/strict';
import { keccak256 } from 'ethers';
import {
  inspectNetworkIdentity,
  NetworkIdentityConfig,
} from '../../frontend/src/app/shared/network-identity';
import { formatNetworkDisplay } from '../../frontend/src/app/shared/network-display';
import { verifyRpcChainId } from '../network-identity';

const TEST_BYTECODE = '0x60006000fd';
const CONFIG: NetworkIdentityConfig = {
  expectedChainId: 11155111n,
  networkName: 'Ethereum Sepolia',
  contractAddress: '0x4A2d30fB4AF5e53AaF7444Ef5e066F8c21292A39',
  expectedContractAddress: '0x4A2d30fB4AF5e53AaF7444Ef5e066F8c21292A39',
  contractChainId: 11155111,
  runtimeBytecodeHash: keccak256(TEST_BYTECODE),
};

test('backend verifies live eth_chainId against its configured expected chain', async () => {
  let reads = 0;
  const actual = await verifyRpcChainId(11155111n, async () => {
    reads += 1;
    return '0xaa36a7';
  });
  assert.equal(actual, 11155111n);
  assert.equal(reads, 1);
  await assert.rejects(verifyRpcChainId(11155111n, async () => '0x1'), /unexpected blockchain network/);
  await assert.rejects(verifyRpcChainId(11155111n, async () => {
    throw new Error('network unavailable');
  }), /RPC chain identification unavailable/);
  await assert.rejects(verifyRpcChainId(null, async () => {
    throw new Error('must not query without expected chain');
  }), /expected chain ID is not configured/);
});

test('network identity uses eth_chainId and displays only a verified runtime network', async () => {
  let method = '';
  const status = await inspectNetworkIdentity(CONFIG, {
    async send(requestMethod) {
      method = requestMethod;
      return '0xaa36a7';
    },
    async getCode() {
      return TEST_BYTECODE;
    },
  });
  assert.equal(method, 'eth_chainId');
  assert.deepEqual(status, {
    kind: 'verified',
    chainId: 11155111n,
    networkName: 'Ethereum Sepolia',
  });
  assert.equal(formatNetworkDisplay(status), 'chainId 11155111 · Ethereum Sepolia');
});

test('unexpected chain and unavailable RPC never fall back to the configured network', async () => {
  const unexpected = await inspectNetworkIdentity(CONFIG, {
    async send() { return '0x1'; },
    async getCode() { throw new Error('must not fetch contract on a wrong chain'); },
  });
  assert.deepEqual(unexpected, { kind: 'unexpected', actualChainId: 1n });
  assert.equal(formatNetworkDisplay(unexpected), 'Unexpected network (chainId 1)');

  const unavailable = await inspectNetworkIdentity(CONFIG, {
    async send() { throw new Error('offline'); },
    async getCode() { return TEST_BYTECODE; },
  });
  assert.deepEqual(unavailable, { kind: 'unavailable' });
  assert.equal(formatNetworkDisplay(unavailable), 'Network unavailable');
});

test('inconsistent contract metadata or bytecode cannot produce a verified network', async () => {
  let rpcCalls = 0;
  const metadataMismatch = await inspectNetworkIdentity({
    ...CONFIG,
    contractChainId: 31337,
  }, {
    async send() { rpcCalls += 1; return '0xaa36a7'; },
    async getCode() { return TEST_BYTECODE; },
  });
  assert.deepEqual(metadataMismatch, { kind: 'unavailable' });
  assert.equal(rpcCalls, 0);

  const codeMismatch = await inspectNetworkIdentity(CONFIG, {
    async send() { return '0xaa36a7'; },
    async getCode() { return '0x6000'; },
  });
  assert.deepEqual(codeMismatch, { kind: 'unavailable' });
});
