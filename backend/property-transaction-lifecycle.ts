export type PropertyTransactionStatus =
  | 'pending'
  | 'confirmed'
  | 'failed'
  | 'reverted'
  | 'unavailable';

export function classifyPropertyReceipt(
  receipt: unknown,
): 'confirmed' | 'reverted' | 'unavailable' {
  if (!receipt || typeof receipt !== 'object') return 'unavailable';
  const status = (receipt as { status?: unknown }).status;
  if (status === 1n || status === 1 || status === '0x1') return 'confirmed';
  if (status === 0n || status === 0 || status === '0x0') return 'reverted';
  return 'unavailable';
}

export function nextPropertyTransactionStatus(
  existing: PropertyTransactionStatus,
  observed: PropertyTransactionStatus,
): PropertyTransactionStatus {
  if (existing === 'confirmed' || existing === 'failed' || existing === 'reverted') {
    return existing;
  }
  if (observed === 'pending' || observed === 'unavailable') return 'pending';
  return observed;
}

export function nextPropertySyncBlock(
  lastProcessedBlock: number,
  finalizedBlock: number,
  maxRange = 500,
): { startBlock: number; endBlock: number } | null {
  if (
    !Number.isSafeInteger(lastProcessedBlock)
    || lastProcessedBlock < 0
    || !Number.isSafeInteger(finalizedBlock)
    || finalizedBlock < 0
  ) {
    throw new Error('invalid property sync block range');
  }
  const startBlock = lastProcessedBlock + 1;
  if (startBlock > finalizedBlock) return null;
  const safeRange = Number.isSafeInteger(maxRange) && maxRange > 0 ? maxRange : 500;
  return { startBlock, endBlock: Math.min(finalizedBlock, startBlock + safeRange - 1) };
}
