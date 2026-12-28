import { keccak256 } from 'ethers';
import contractMeta from '../../assets/PropertyProof.json';
import { environment as productionEnvironment } from '../../environments/environment.production';
import { formatNetworkDisplay } from './network-display';
import { inspectNetworkIdentity } from './network-identity';
import { hasFreshVerifiedNetworkStatus } from '../services/network-status.service';

describe('network display', () => {
  const testBytecode = '0x60006000fd';
  const config = {
    expectedChainId: productionEnvironment.chainId,
    networkName: 'Ethereum Sepolia',
    contractAddress: contractMeta.address,
    expectedContractAddress: contractMeta.expectedAddress,
    contractChainId: contractMeta.chainId,
    runtimeBytecodeHash: keccak256(testBytecode),
  };

  it('displays the network only after runtime chain and contract verification', async () => {
    const status = await inspectNetworkIdentity(config, {
      send: async (method) => {
        expect(method).toBe('eth_chainId');
        return '0xaa36a7';
      },
      getCode: async () => testBytecode,
    });
    expect(formatNetworkDisplay(status)).toBe('chainId 11155111 · Ethereum Sepolia');
  });

  it('shows an unexpected runtime chain without assuming a network label', async () => {
    const status = await inspectNetworkIdentity(config, {
      send: async () => '0x1',
      getCode: async () => testBytecode,
    });
    expect(status.kind).toBe('unexpected');
    expect(formatNetworkDisplay(status)).toBe('Unexpected network (chainId 1)');
  });

  it('reports an unavailable RPC without a configured-chain fallback', async () => {
    const status = await inspectNetworkIdentity(config, {
      send: async () => { throw new Error('offline'); },
      getCode: async () => '0x',
    });
    expect(formatNetworkDisplay(status)).toBe('Network unavailable');
  });

  it('keeps production configured for the deployed Sepolia contract', () => {
    expect(productionEnvironment.production).toBeTrue();
    expect(productionEnvironment.chainId).toBe(11155111n);
    expect(productionEnvironment.chainId).not.toBe(31337n);
    expect(productionEnvironment.rpcUrl).toBe('https://ethereum-sepolia-rpc.publicnode.com');
    expect(contractMeta.expectedAddress).toBe('0x4A2d30fB4AF5e53AaF7444Ef5e066F8c21292A39');
    expect(contractMeta.chainId).toBe(Number(productionEnvironment.chainId));
  });

  it('reuses verified RPC identity briefly and never caches an unavailable state', () => {
    const verified = {
      kind: 'verified' as const,
      chainId: productionEnvironment.chainId,
      networkName: productionEnvironment.networkName,
    };
    expect(hasFreshVerifiedNetworkStatus(verified, 1_000, 1_001)).toBeTrue();
    expect(hasFreshVerifiedNetworkStatus(verified, 1_000, 301_000)).toBeFalse();
    expect(hasFreshVerifiedNetworkStatus({ kind: 'unavailable' }, 1_000, 1_001)).toBeFalse();
  });
});
