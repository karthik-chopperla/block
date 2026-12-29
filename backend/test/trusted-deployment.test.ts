import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  hasTrustedDeploymentConfiguration,
  loadContractMetadata,
  TrustedDeploymentConfiguration,
} from '../trusted-deployment';

const expectedAddress = '0x4A2d30fB4AF5e53AaF7444Ef5e066F8c21292A39';
const expectedHash = '0x3efbeb2da39c9318757e9da00c81767f4d165b4235c2e88efed0b7db4717ea41';
const sepoliaDeployment = {
  address: expectedAddress,
  expectedAddress,
  runtimeBytecodeHash: expectedHash,
  chainId: 11155111,
  network: 'sepolia',
};

function configuration(
  overrides: Partial<TrustedDeploymentConfiguration> = {},
): TrustedDeploymentConfiguration {
  return {
    chainId: 11155111n,
    contractAddress: expectedAddress,
    trustedContractAddress: expectedAddress,
    trustedRuntimeBytecodeHash: expectedHash,
    metadata: sepoliaDeployment,
    ...overrides,
  };
}

test('trusted Sepolia chain, address, and runtime hash are accepted', () => {
  assert.equal(hasTrustedDeploymentConfiguration(configuration()), true);
});

test('wrong chain ID is rejected', () => {
  assert.equal(hasTrustedDeploymentConfiguration(configuration({ chainId: 1n })), false);
  assert.equal(
    hasTrustedDeploymentConfiguration(configuration({
      metadata: { ...sepoliaDeployment, chainId: 1 },
    })),
    false,
  );
});

test('address and runtime hash comparisons normalize hexadecimal casing', () => {
  assert.equal(
    hasTrustedDeploymentConfiguration(configuration({
      contractAddress: expectedAddress.toLowerCase(),
      trustedContractAddress: expectedAddress.toLowerCase(),
      trustedRuntimeBytecodeHash: `0x${expectedHash.slice(2).toUpperCase()}`,
    })),
    true,
  );
});

test('wrong contract address is rejected', () => {
  assert.equal(
    hasTrustedDeploymentConfiguration(configuration({
      contractAddress: '0x0000000000000000000000000000000000000001',
    })),
    false,
  );
});

test('wrong runtime hash is rejected', () => {
  assert.equal(
    hasTrustedDeploymentConfiguration(configuration({
      trustedRuntimeBytecodeHash: `0x${'0'.repeat(64)}`,
    })),
    false,
  );
});

test('missing or malformed deployment metadata fails closed', () => {
  assert.equal(hasTrustedDeploymentConfiguration(configuration({ metadata: {} })), false);

  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'property-proof-metadata-'));
  const deploymentDirectory = path.join(temporaryDirectory, 'deployment');
  fs.mkdirSync(deploymentDirectory);
  try {
    const missingMetadata = loadContractMetadata(temporaryDirectory, true);
    assert.deepEqual(missingMetadata, {});
    assert.equal(
      hasTrustedDeploymentConfiguration(configuration({ metadata: missingMetadata })),
      false,
    );

    fs.writeFileSync(path.join(deploymentDirectory, 'PropertyProof.json'), '{malformed');
    assert.throws(
      () => loadContractMetadata(temporaryDirectory, true),
      /trusted contract metadata is malformed/,
    );
  } finally {
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test('production build loads the bundled Sepolia deployment metadata', () => {
  const productionBuildRoot = path.resolve(__dirname, '..', 'dist');
  const metadata = loadContractMetadata(productionBuildRoot, true);
  assert.equal(metadata.chainId, sepoliaDeployment.chainId);
  assert.equal(metadata.expectedAddress, sepoliaDeployment.expectedAddress);
  assert.equal(metadata.runtimeBytecodeHash, sepoliaDeployment.runtimeBytecodeHash);
  assert.equal(hasTrustedDeploymentConfiguration(configuration({ metadata })), true);
});
