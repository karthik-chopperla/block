import { isAddress, keccak256 } from 'ethers';

export type NetworkIdentityStatus =
  | { kind: 'checking' }
  | { kind: 'unavailable' }
  | { kind: 'unexpected'; actualChainId: bigint }
  | { kind: 'verified'; chainId: bigint; networkName: string };

export interface NetworkIdentityConfig {
  expectedChainId: bigint;
  networkName: string;
  contractAddress: string;
  expectedContractAddress: string;
  contractChainId: number;
  runtimeBytecodeHash: string;
}

export interface NetworkIdentityRpc {
  send(method: string, params: Array<unknown>): Promise<unknown>;
  getCode(address: string): Promise<string>;
}

export function parseRpcChainId(value: unknown): bigint {
  if (typeof value !== 'string' || !/^(?:0x[0-9a-f]+|[0-9]+)$/i.test(value)) {
    throw new Error('RPC returned an invalid chain ID');
  }
  return BigInt(value);
}

export async function inspectNetworkIdentity(
  config: NetworkIdentityConfig,
  rpc: NetworkIdentityRpc,
): Promise<NetworkIdentityStatus> {
  if (
    !config.networkName.trim()
    || !Number.isSafeInteger(config.contractChainId)
    || BigInt(config.contractChainId) !== config.expectedChainId
    || !isAddress(config.contractAddress)
    || !isAddress(config.expectedContractAddress)
    || config.contractAddress.toLowerCase() !== config.expectedContractAddress.toLowerCase()
    || !/^0x[0-9a-f]{64}$/i.test(config.runtimeBytecodeHash)
  ) {
    return { kind: 'unavailable' };
  }

  let actualChainId: bigint;
  try {
    actualChainId = parseRpcChainId(await rpc.send('eth_chainId', []));
  } catch {
    return { kind: 'unavailable' };
  }
  if (actualChainId !== config.expectedChainId) {
    return { kind: 'unexpected', actualChainId };
  }

  try {
    const code = await rpc.getCode(config.contractAddress);
    if (!code || code === '0x') return { kind: 'unavailable' };
    if (keccak256(code).toLowerCase() !== config.runtimeBytecodeHash.toLowerCase()) {
      return { kind: 'unavailable' };
    }
  } catch {
    return { kind: 'unavailable' };
  }

  return {
    kind: 'verified',
    chainId: actualChainId,
    networkName: config.networkName,
  };
}
