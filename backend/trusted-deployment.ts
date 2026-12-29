import fs from 'node:fs';
import path from 'node:path';
import { getAddress, isAddress } from 'ethers';

export interface ContractMetadata {
  address?: string;
  expectedAddress?: string;
  runtimeBytecodeHash?: string;
  chainId?: number;
}

export interface TrustedDeploymentConfiguration {
  chainId: bigint | null;
  contractAddress: string | undefined;
  trustedContractAddress: string | undefined;
  trustedRuntimeBytecodeHash: string | undefined;
  metadata: ContractMetadata;
}

export function loadContractMetadata(
  rootDirectory: string,
  production: boolean,
): ContractMetadata {
  const metadataPath = production
    ? path.join(rootDirectory, 'deployment', 'PropertyProof.json')
    : path.join(rootDirectory, '..', 'frontend', 'src', 'assets', 'PropertyProof.json');
  if (!fs.existsSync(metadataPath)) return {};

  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(metadataPath, 'utf8'));
  } catch {
    throw new Error('trusted contract metadata is malformed');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('trusted contract metadata is malformed');
  }
  return parsed as ContractMetadata;
}

export function hasTrustedDeploymentConfiguration(
  configuration: TrustedDeploymentConfiguration,
): boolean {
  const {
    chainId,
    contractAddress,
    trustedContractAddress,
    trustedRuntimeBytecodeHash,
    metadata,
  } = configuration;
  if (
    chainId === null
    || !contractAddress
    || !trustedContractAddress
    || !trustedRuntimeBytecodeHash
    || typeof metadata.expectedAddress !== 'string'
    || typeof metadata.runtimeBytecodeHash !== 'string'
    || typeof metadata.chainId !== 'number'
    || !/^0x[0-9a-f]{64}$/i.test(trustedRuntimeBytecodeHash)
    || !/^0x[0-9a-f]{64}$/i.test(metadata.runtimeBytecodeHash)
    || !Number.isSafeInteger(metadata.chainId)
    || BigInt(metadata.chainId) !== chainId
    || !isAddress(contractAddress)
    || !isAddress(trustedContractAddress)
    || !isAddress(metadata.expectedAddress)
    || getAddress(contractAddress).toLowerCase()
      !== getAddress(trustedContractAddress).toLowerCase()
    || getAddress(trustedContractAddress).toLowerCase()
      !== getAddress(metadata.expectedAddress).toLowerCase()
    || trustedRuntimeBytecodeHash.toLowerCase()
      !== metadata.runtimeBytecodeHash.toLowerCase()
  ) {
    return false;
  }
  return true;
}
