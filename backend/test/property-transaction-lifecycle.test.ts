import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyPropertyReceipt,
  nextPropertyTransactionStatus,
  nextPropertySyncBlock,
} from '../property-transaction-lifecycle';

test('classifyPropertyReceipt distinguishes confirmed, reverted, and unavailable', () => {
  assert.equal(classifyPropertyReceipt({ status: 1 }), 'confirmed');
  assert.equal(classifyPropertyReceipt({ status: 1n }), 'confirmed');
  assert.equal(classifyPropertyReceipt({ status: '0x1' }), 'confirmed');
  assert.equal(classifyPropertyReceipt({ status: 0 }), 'reverted');
  assert.equal(classifyPropertyReceipt({ status: 0n }), 'reverted');
  assert.equal(classifyPropertyReceipt({ status: '0x0' }), 'reverted');
  assert.equal(classifyPropertyReceipt(null), 'unavailable');
  assert.equal(classifyPropertyReceipt({ status: 'unknown' }), 'unavailable');
});

test('transaction status transitions never overwrite confirmed or failed terminal states', () => {
  assert.equal(nextPropertyTransactionStatus('confirmed', 'reverted'), 'confirmed');
  assert.equal(nextPropertyTransactionStatus('failed', 'confirmed'), 'failed');
  assert.equal(nextPropertyTransactionStatus('reverted', 'confirmed'), 'reverted');
  assert.equal(nextPropertyTransactionStatus('pending', 'confirmed'), 'confirmed');
  assert.equal(nextPropertyTransactionStatus('pending', 'unavailable'), 'pending');
});

test('property event sync resumes after missed blocks and stops at finalized block', () => {
  assert.deepEqual(nextPropertySyncBlock(100, 620), { startBlock: 101, endBlock: 600 });
  assert.equal(nextPropertySyncBlock(620, 620), null);
  assert.deepEqual(nextPropertySyncBlock(620, 700, 20), { startBlock: 621, endBlock: 640 });
});

test('unconfirmed transaction receipts remain unavailable rather than confirmed', () => {
  assert.equal(classifyPropertyReceipt({ status: 1 }), 'confirmed');
  assert.equal(nextPropertyTransactionStatus('pending', 'unavailable'), 'pending');
});
