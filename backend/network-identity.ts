export async function verifyRpcChainId(
  expectedChainId: bigint | null,
  readChainId: () => Promise<unknown>,
): Promise<bigint> {
  if (expectedChainId === null) throw new Error('expected chain ID is not configured');

  let actualChainId: bigint;
  try {
    const value = await readChainId();
    if (
      typeof value !== 'string'
      || !/^(?:0x[0-9a-f]+|[0-9]+)$/i.test(value)
    ) {
      throw new Error('invalid chain ID value');
    }
    actualChainId = BigInt(value);
  } catch {
    throw new Error('RPC chain identification unavailable');
  }
  if (actualChainId !== expectedChainId) throw new Error('unexpected blockchain network');
  return actualChainId;
}
