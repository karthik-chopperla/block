export const PROPERTY_EVENT_QUERY_BATCH_SIZE = 10;

export function propertySyncRunEndBlock(startBlock: number, finalizedBlock: number): number {
  if (
    !Number.isSafeInteger(startBlock)
    || !Number.isSafeInteger(finalizedBlock)
    || startBlock < 0
    || finalizedBlock < startBlock
  ) {
    throw new RangeError('invalid property sync block range');
  }
  return Math.min(
    finalizedBlock,
    startBlock + PROPERTY_EVENT_QUERY_BATCH_SIZE - 1,
  );
}

export async function queryEventsInBlockBatches<T>(
  fromBlock: number,
  toBlock: number,
  query: (from: number, to: number) => Promise<readonly T[]>,
): Promise<T[]> {
  if (
    !Number.isSafeInteger(fromBlock)
    || !Number.isSafeInteger(toBlock)
    || fromBlock < 0
    || toBlock < fromBlock
  ) {
    throw new RangeError('invalid event query block range');
  }

  const events: T[] = [];
  for (let start = fromBlock; start <= toBlock;) {
    const end = start + Math.min(PROPERTY_EVENT_QUERY_BATCH_SIZE - 1, toBlock - start);
    events.push(...await query(start, end));
    start = end + 1;
  }
  return events;
}

export interface PropertyChainRevision {
  docHash: unknown;
  recordedOwner: unknown;
  timestamp: unknown;
  note: unknown;
  submitter: unknown;
  fileURL: unknown;
}

export interface PropertyRevisionEvent {
  propertyId: string;
  transactionHash: string;
  blockNumber: number;
  logIndex: number;
  revisionIndex: number;
  docHash: string;
  submitter: string;
  recordedOwner?: string;
  occurredAt: string;
}

export interface PropertyRevisionRecord {
  propertyId: string;
  revisionIndex: number;
  docHash: string;
  recordedOwner: string;
  submitter: string;
  note: string;
  fileURL: string;
  transactionHash: string;
  blockNumber: number;
  logIndex: number;
  occurredAt: string;
}

export interface PropertyOwnershipEvent {
  propertyId: string;
  previousOwner: string;
  newOwner: string;
  transactionHash: string;
  blockNumber: number;
  logIndex: number;
  occurredAt: string;
}

export type PropertyOwnershipRecord = PropertyOwnershipEvent;

export interface PropertyBlockFingerprint {
  blockNumber: number;
  hash: string | null;
  parentHash: string | null;
}

export interface PropertyEventIdentity {
  transactionHash: string;
  logIndex: number;
  blockNumber: number;
  eventName: string;
  propertyId: string;
}

export interface PropertyOwnershipReplayEvent extends PropertyEventIdentity {
  args: Record<string, unknown>;
}

function propertyEventIdentityKey(event: PropertyEventIdentity): string {
  return `${event.transactionHash.toLowerCase()}:${event.logIndex}`;
}

export function findFirstReorganizedPropertyBlock(
  storedBlocks: readonly PropertyBlockFingerprint[],
  canonicalBlocks: readonly PropertyBlockFingerprint[],
  storedEvents: readonly PropertyEventIdentity[],
  canonicalEvents: readonly PropertyEventIdentity[],
  legacyTip?: { blockNumber: number; hash: string | null },
): number | null {
  let firstMismatch: number | null = null;
  const canonicalByNumber = new Map(canonicalBlocks.map((block) => [block.blockNumber, block]));
  for (const stored of storedBlocks) {
    const canonical = canonicalByNumber.get(stored.blockNumber);
    if (
      !canonical
      || !canonical.hash
      || stored.hash?.toLowerCase() !== canonical.hash.toLowerCase()
      || stored.parentHash?.toLowerCase() !== canonical.parentHash?.toLowerCase()
    ) {
      firstMismatch = firstMismatch === null
        ? stored.blockNumber
        : Math.min(firstMismatch, stored.blockNumber);
    }
  }

  const storedByIdentity = new Map(storedEvents.map((event) => [propertyEventIdentityKey(event), event]));
  const canonicalByIdentity = new Map(canonicalEvents.map((event) => [propertyEventIdentityKey(event), event]));
  for (const [identity, stored] of storedByIdentity) {
    const canonical = canonicalByIdentity.get(identity);
    if (
      !canonical
      || stored.blockNumber !== canonical.blockNumber
      || stored.eventName !== canonical.eventName
      || stored.propertyId !== canonical.propertyId
    ) {
      firstMismatch = firstMismatch === null
        ? stored.blockNumber
        : Math.min(firstMismatch, stored.blockNumber);
      if (canonical) firstMismatch = Math.min(firstMismatch, canonical.blockNumber);
    }
  }
  for (const [identity, canonical] of canonicalByIdentity) {
    if (storedByIdentity.has(identity)) continue;
    firstMismatch = firstMismatch === null
      ? canonical.blockNumber
      : Math.min(firstMismatch, canonical.blockNumber);
  }
  if (legacyTip?.hash) {
    const canonicalTip = canonicalByNumber.get(legacyTip.blockNumber);
    if (
      canonicalTip?.hash
      && legacyTip.hash.toLowerCase() !== canonicalTip.hash.toLowerCase()
    ) {
      firstMismatch = firstMismatch === null ? 1 : Math.min(firstMismatch, 1);
    }
  }
  return firstMismatch;
}

export function canonicalPropertyEventsFromBlock<T extends { blockNumber: number; logIndex: number; transactionHash: string }>(
  events: readonly T[],
  firstBlock: number,
): T[] {
  return orderPropertyEvents(events.filter((event) => event.blockNumber >= firstBlock));
}

export function replayPropertyOwnersFromCanonicalEvents(
  events: readonly PropertyOwnershipReplayEvent[],
): Map<string, string> {
  const owners = new Map<string, string>();
  const addressPattern = /^0x[0-9a-fA-F]{40}$/;
  for (const event of orderPropertyEvents(events)) {
    let owner: unknown;
    if (event.eventName === 'PropertyRegistered') owner = event.args.recordedOwner;
    else if (event.eventName === 'OwnershipTransferred') owner = event.args.to;
    else continue;
    if (!addressPattern.test(String(owner ?? ''))) {
      throw new Error(`invalid owner in canonical property event ${event.transactionHash}`);
    }
    owners.set(event.propertyId, String(owner).toLowerCase());
  }
  return owners;
}

export function reconstructPropertyOwnership(
  event: PropertyOwnershipEvent,
): PropertyOwnershipRecord {
  const addressPattern = /^0x[0-9a-fA-F]{40}$/;
  if (
    !event.propertyId
    || !addressPattern.test(event.previousOwner)
    || !addressPattern.test(event.newOwner)
    || !/^0x[0-9a-fA-F]{64}$/.test(event.transactionHash)
    || !Number.isSafeInteger(event.blockNumber)
    || event.blockNumber < 0
    || !Number.isSafeInteger(event.logIndex)
    || event.logIndex < 0
    || !Number.isFinite(Date.parse(event.occurredAt))
  ) {
    throw new Error('invalid property ownership event');
  }
  return { ...event };
}

export function propertyEventLogIndex(event: {
  index?: number;
  logIndex?: number;
  log?: { index?: number };
}): number {
  const index = event.log?.index ?? event.index ?? event.logIndex;
  if (!Number.isSafeInteger(index) || Number(index) < 0) {
    throw new Error('property contract event has invalid log index');
  }
  return Number(index);
}

export function reconstructPropertyRevision(
  event: PropertyRevisionEvent,
  history: readonly PropertyChainRevision[],
): PropertyRevisionRecord {
  const revision = history[event.revisionIndex];
  if (!revision) {
    throw new Error(`contract history missing revision ${event.revisionIndex}`);
  }
  const docHash = String(revision.docHash);
  const submitter = String(revision.submitter);
  if (
    docHash.toLowerCase() !== event.docHash.toLowerCase()
    || submitter.toLowerCase() !== event.submitter.toLowerCase()
  ) {
    throw new Error(`contract history does not match revision event ${event.transactionHash}`);
  }
  const timestamp = Number(revision.timestamp);
  const eventTimestamp = Date.parse(event.occurredAt);
  if (
    !Number.isSafeInteger(timestamp)
    || timestamp <= 0
    || !Number.isSafeInteger(eventTimestamp)
    || eventTimestamp !== timestamp * 1000
  ) {
    throw new Error(`contract history has invalid timestamp for ${event.transactionHash}`);
  }
  const recordedOwner = String(revision.recordedOwner);
  if (event.recordedOwner && recordedOwner.toLowerCase() !== event.recordedOwner.toLowerCase()) {
    throw new Error(`contract history owner does not match registration event ${event.transactionHash}`);
  }
  return {
    propertyId: event.propertyId,
    revisionIndex: event.revisionIndex,
    docHash,
    recordedOwner,
    submitter,
    note: String(revision.note),
    fileURL: String(revision.fileURL),
    transactionHash: event.transactionHash,
    blockNumber: event.blockNumber,
    logIndex: event.logIndex,
    occurredAt: new Date(timestamp * 1000).toISOString(),
  };
}

export function orderPropertyEvents<T extends {
  blockNumber: number;
  logIndex: number;
  transactionHash: string;
}>(events: readonly T[]): T[] {
  return [...events].sort((a, b) =>
    a.blockNumber - b.blockNumber
    || a.logIndex - b.logIndex
    || a.transactionHash.localeCompare(b.transactionHash),
  );
}
