import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  canonicalPropertyEventsFromBlock,
  findFirstReorganizedPropertyBlock,
  orderPropertyEvents,
  propertyEventLogIndex,
  propertySyncRunEndBlock,
  queryEventsInBlockBatches,
  reconstructPropertyOwnership,
  reconstructPropertyRevision,
  replayPropertyOwnersFromCanonicalEvents,
  PropertyChainRevision,
  PropertyOwnershipReplayEvent,
  PropertyRevisionEvent,
} from '../property-event-sync';

test('property sync advances in at most 10 finalized blocks per interval', () => {
  assert.equal(propertySyncRunEndBlock(1, 100), 10);
  assert.equal(propertySyncRunEndBlock(11, 100), 20);
  assert.equal(propertySyncRunEndBlock(21, 25), 25);
});

test('event RPC queries use complete, non-overlapping batches of at most 10 blocks', async () => {
  const queriedRanges: Array<[number, number]> = [];
  const events = await queryEventsInBlockBatches(1, 21, async (from, to) => {
    queriedRanges.push([from, to]);
    return Array.from({ length: to - from + 1 }, (_, offset) => from + offset);
  });

  assert.deepEqual(queriedRanges, [[1, 10], [11, 20], [21, 21]]);
  assert.deepEqual(events, Array.from({ length: 21 }, (_, index) => index + 1));
});

test('failed event batch rejects the sync and a retry re-reads the complete range', async () => {
  const firstAttemptRanges: Array<[number, number]> = [];
  let failSecondBatch = true;
  await assert.rejects(queryEventsInBlockBatches(1, 21, async (from, to) => {
    firstAttemptRanges.push([from, to]);
    if (from === 11 && failSecondBatch) {
      failSecondBatch = false;
      throw new Error('temporary RPC failure');
    }
    return Array.from({ length: to - from + 1 }, (_, offset) => from + offset);
  }), /temporary RPC failure/);

  const retryRanges: Array<[number, number]> = [];
  const retriedEvents = await queryEventsInBlockBatches(1, 21, async (from, to) => {
    retryRanges.push([from, to]);
    return Array.from({ length: to - from + 1 }, (_, offset) => from + offset);
  });

  assert.deepEqual(firstAttemptRanges, [[1, 10], [11, 20]]);
  assert.deepEqual(retryRanges, [[1, 10], [11, 20], [21, 21]]);
  assert.equal(new Set(retriedEvents).size, 21);
  assert.deepEqual(retriedEvents, Array.from({ length: 21 }, (_, index) => index + 1));
});

test('missed amendment event reconstructs its full revision row from trusted contract history', () => {
  const history: PropertyChainRevision[] = [
    {
      docHash: `0x${'1'.repeat(64)}`,
      recordedOwner: '0x0000000000000000000000000000000000000011',
      timestamp: 1_700_000_000n,
      note: 'registration',
      submitter: '0x0000000000000000000000000000000000000022',
      fileURL: 'private-object:revision-0',
    },
    {
      docHash: `0x${'2'.repeat(64)}`,
      recordedOwner: '0x0000000000000000000000000000000000000011',
      timestamp: 1_700_000_100n,
      note: 'corrected parcel boundary',
      submitter: '0x0000000000000000000000000000000000000033',
      fileURL: 'private-object:revision-1',
    },
  ];
  const event: PropertyRevisionEvent = {
    propertyId: 'parcel-42',
    transactionHash: `0x${'a'.repeat(64)}`,
    blockNumber: 120,
    logIndex: 4,
    revisionIndex: 1,
    docHash: `0x${'2'.repeat(64)}`,
    submitter: '0x0000000000000000000000000000000000000033',
    occurredAt: '2023-11-14T22:15:00.000Z',
  };

  assert.deepEqual(reconstructPropertyRevision(event, history), {
    propertyId: 'parcel-42',
    revisionIndex: 1,
    docHash: history[1].docHash,
    recordedOwner: history[1].recordedOwner,
    submitter: history[1].submitter,
    note: history[1].note,
    fileURL: history[1].fileURL,
    transactionHash: event.transactionHash,
    blockNumber: event.blockNumber,
    logIndex: event.logIndex,
    occurredAt: '2023-11-14T22:15:00.000Z',
  });
});

test('revision reconstruction rejects missing or event-mismatched contract data', () => {
  const event: PropertyRevisionEvent = {
    propertyId: 'parcel-42',
    transactionHash: `0x${'a'.repeat(64)}`,
    blockNumber: 120,
    logIndex: 4,
    revisionIndex: 1,
    docHash: `0x${'2'.repeat(64)}`,
    submitter: '0x0000000000000000000000000000000000000033',
    occurredAt: '2023-11-14T22:15:00.000Z',
  };
  assert.throws(() => reconstructPropertyRevision(event, []), /missing revision/);
  assert.throws(() => reconstructPropertyRevision(event, [
    {
      docHash: `0x${'1'.repeat(64)}`,
      recordedOwner: '0x0000000000000000000000000000000000000011',
      timestamp: 1_700_000_000n,
      note: 'registration',
      submitter: event.submitter,
      fileURL: '',
    },
    {
      docHash: `0x${'3'.repeat(64)}`,
      recordedOwner: '0x0000000000000000000000000000000000000011',
      timestamp: 1_700_000_100n,
      note: 'not matching',
      submitter: event.submitter,
      fileURL: '',
    },
  ]), /does not match/);
});

test('registration and transfer events produce complete ownership history rows', () => {
  const timestamp = '2023-11-14T22:15:00.000Z';
  const registration = reconstructPropertyOwnership({
    propertyId: 'parcel-42',
    previousOwner: '0x0000000000000000000000000000000000000000',
    newOwner: '0x0000000000000000000000000000000000000011',
    transactionHash: `0x${'a'.repeat(64)}`,
    blockNumber: 120,
    logIndex: 2,
    occurredAt: timestamp,
  });
  const transfer = reconstructPropertyOwnership({
    propertyId: 'parcel-42',
    previousOwner: '0x0000000000000000000000000000000000000011',
    newOwner: '0x0000000000000000000000000000000000000044',
    transactionHash: `0x${'b'.repeat(64)}`,
    blockNumber: 121,
    logIndex: 1,
    occurredAt: timestamp,
  });

  assert.equal(registration.previousOwner, '0x0000000000000000000000000000000000000000');
  assert.equal(registration.newOwner, '0x0000000000000000000000000000000000000011');
  assert.equal(transfer.previousOwner, registration.newOwner);
  assert.equal(transfer.newOwner, '0x0000000000000000000000000000000000000044');
  assert.equal(transfer.transactionHash, `0x${'b'.repeat(64)}`);
});

test('property sync orders events globally by block and log index', () => {
  const events = [
    { blockNumber: 12, logIndex: 2, transactionHash: '0xb' },
    { blockNumber: 11, logIndex: 3, transactionHash: '0xc' },
    { blockNumber: 11, logIndex: 1, transactionHash: '0xa' },
  ];
  assert.deepEqual(orderPropertyEvents(events).map((event) => event.transactionHash), [
    '0xa',
    '0xc',
    '0xb',
  ]);
});

test('property sync reads ethers event log indexes and rejects missing indexes', () => {
  assert.equal(propertyEventLogIndex({ index: 7 }), 7);
  assert.equal(propertyEventLogIndex({ log: { index: 8 } }), 8);
  assert.equal(propertyEventLogIndex({ logIndex: 9 }), 9);
  assert.throws(() => propertyEventLogIndex({}), /invalid log index/);
});

test('canonical reorganization replay replaces ownership and reconstructs amendment history', () => {
  const alice = '0x0000000000000000000000000000000000000011';
  const bob = '0x0000000000000000000000000000000000000044';
  const oldTransferHash = `0x${'b'.repeat(64)}`;
  const canonicalTransferHash = `0x${'c'.repeat(64)}`;
  const amendmentHash = `0x${'d'.repeat(64)}`;
  const storedEvents = [
    {
      transactionHash: `0x${'a'.repeat(64)}`,
      logIndex: 0,
      blockNumber: 100,
      eventName: 'PropertyRegistered',
      propertyId: 'parcel-42',
    },
    {
      transactionHash: oldTransferHash,
      logIndex: 0,
      blockNumber: 101,
      eventName: 'OwnershipTransferred',
      propertyId: 'parcel-42',
    },
  ];
  const canonicalEvents: PropertyOwnershipReplayEvent[] = [
    {
      ...storedEvents[0],
      args: { recordedOwner: alice },
    },
    {
      transactionHash: canonicalTransferHash,
      logIndex: 0,
      blockNumber: 101,
      eventName: 'OwnershipTransferred',
      propertyId: 'parcel-42',
      args: { from: alice, to: bob },
    },
    {
      transactionHash: amendmentHash,
      logIndex: 1,
      blockNumber: 102,
      eventName: 'PropertyAmended',
      propertyId: 'parcel-42',
      args: {
        revisionIndex: 1,
        docHash: `0x${'2'.repeat(64)}`,
        submitter: alice,
      },
    },
  ];
  const firstMismatch = findFirstReorganizedPropertyBlock(
    [
      { blockNumber: 100, hash: '0xold100', parentHash: '0xold99' },
      { blockNumber: 101, hash: '0xold101', parentHash: '0xold100' },
      { blockNumber: 102, hash: '0xold102', parentHash: '0xold101' },
    ],
    [
      { blockNumber: 100, hash: '0xold100', parentHash: '0xold99' },
      { blockNumber: 101, hash: '0xnew101', parentHash: '0xold100' },
      { blockNumber: 102, hash: '0xnew102', parentHash: '0xnew101' },
    ],
    storedEvents,
    canonicalEvents,
  );
  assert.equal(firstMismatch, 101);
  assert.equal(findFirstReorganizedPropertyBlock(
    [],
    [{ blockNumber: 102, hash: '0xnew102', parentHash: '0xnew101' }],
    [],
    [],
    { blockNumber: 102, hash: '0xold102' },
  ), 1);

  const replayed = canonicalPropertyEventsFromBlock(canonicalEvents, firstMismatch);
  assert.deepEqual(replayed.map((event) => event.transactionHash), [
    canonicalTransferHash,
    amendmentHash,
  ]);
  assert.equal(
    replayPropertyOwnersFromCanonicalEvents(canonicalEvents).get('parcel-42'),
    bob.toLowerCase(),
  );
  assert.equal(
    replayPropertyOwnersFromCanonicalEvents(canonicalEvents).get('parcel-42'),
    bob.toLowerCase(),
  );

  const revision = reconstructPropertyRevision({
    propertyId: 'parcel-42',
    transactionHash: amendmentHash,
    blockNumber: 102,
    logIndex: 1,
    revisionIndex: 1,
    docHash: `0x${'2'.repeat(64)}`,
    submitter: alice,
    occurredAt: '2023-11-14T22:15:00.000Z',
  }, [
    {
      docHash: `0x${'1'.repeat(64)}`,
      recordedOwner: alice,
      timestamp: 1_700_000_000n,
      note: 'registration',
      submitter: alice,
      fileURL: 'private-object:revision-0',
    },
    {
      docHash: `0x${'2'.repeat(64)}`,
      recordedOwner: alice,
      timestamp: 1_700_000_100n,
      note: 'amendment recovered after restart',
      submitter: alice,
      fileURL: 'private-object:revision-1',
    },
  ]);
  assert.equal(revision.revisionIndex, 1);
  assert.equal(revision.note, 'amendment recovered after restart');
  assert.equal(revision.transactionHash, amendmentHash);
});
