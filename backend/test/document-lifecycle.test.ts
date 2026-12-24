import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import {
  classifyBlockchainDocumentVerification,
  documentArchiveAllowed,
  readDocumentStream,
} from '../document-lifecycle';

test('document archival is blocked for unauthorized or retained documents', () => {
  const safeToArchive = {
    authorized: true,
    activeReview: false,
    activeTransaction: false,
    onChainReference: false,
  };
  assert.equal(documentArchiveAllowed(safeToArchive), true);
  assert.equal(documentArchiveAllowed({ ...safeToArchive, authorized: false }), false);
  assert.equal(documentArchiveAllowed({ ...safeToArchive, activeReview: true }), false);
  assert.equal(documentArchiveAllowed({ ...safeToArchive, activeTransaction: true }), false);
  assert.equal(documentArchiveAllowed({ ...safeToArchive, onChainReference: true }), false);
});

test('blockchain status distinguishes local hashes from trusted on-chain verification', () => {
  assert.equal(classifyBlockchainDocumentVerification({
    propertyId: 'parcel-1',
    localIntegrityVerified: true,
    contractAvailable: false,
    hashExistsOnChain: false,
  }), 'unavailable');
  assert.equal(classifyBlockchainDocumentVerification({
    propertyId: 'parcel-1',
    localIntegrityVerified: true,
    contractAvailable: true,
    hashExistsOnChain: false,
  }), 'mismatch');
  assert.equal(classifyBlockchainDocumentVerification({
    propertyId: 'parcel-1',
    localIntegrityVerified: false,
    contractAvailable: true,
    hashExistsOnChain: true,
  }), 'mismatch');
  assert.equal(classifyBlockchainDocumentVerification({
    propertyId: 'parcel-1',
    localIntegrityVerified: true,
    contractAvailable: true,
    hashExistsOnChain: true,
  }), 'verified');
  assert.equal(classifyBlockchainDocumentVerification({
    propertyId: null,
    localIntegrityVerified: true,
    contractAvailable: false,
    hashExistsOnChain: false,
  }), 'not_applicable');
});

test('retrieval buffering enforces the stored-object size ceiling', async () => {
  await assert.rejects(
    readDocumentStream(Readable.from([Buffer.alloc(10)]), 5),
    /size limit/,
  );
});
