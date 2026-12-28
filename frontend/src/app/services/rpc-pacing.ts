export function parseRetryAfterMs(value: string | undefined, now = Date.now()): number | null {
  if (!value) return null;
  if (/^\d+$/.test(value.trim())) {
    const seconds = Number(value.trim());
    return Number.isSafeInteger(seconds) ? seconds * 1_000 : null;
  }
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - now) : null;
}

export function calculateRpcRetryDelayMs(
  retryAfterMs: number | null,
  minimumIntervalMs: number,
  attempt = 0,
  random = Math.random,
): number {
  const exponential = Math.min(60_000, minimumIntervalMs * (2 ** Math.min(attempt, 5)));
  const jittered = Math.floor(
    minimumIntervalMs + random() * Math.max(0, exponential - minimumIntervalMs),
  );
  return Math.max(minimumIntervalMs, jittered, retryAfterMs ?? 0);
}

export function isRpcRateLimitResponse(statusCode: number, body: unknown): boolean {
  if (statusCode === 429) return true;
  const stack: Array<{ value: unknown; depth: number }> = [{ value: body, depth: 0 }];
  const seen = new Set<object>();
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (current.depth > 4 || typeof current.value !== 'object' || current.value === null) continue;
    if (seen.has(current.value)) continue;
    seen.add(current.value);
    if (Array.isArray(current.value)) {
      for (const value of current.value) stack.push({ value, depth: current.depth + 1 });
      continue;
    }
    const record = current.value as Record<string, unknown>;
    if (
      typeof record['message'] === 'string'
      && /rate.?limit|too many requests|compute units per second|request rate exceeded/i
        .test(record['message'])
    ) {
      return true;
    }
    if (
      typeof record['code'] === 'number'
      && [-32005, -32016].includes(record['code'])
    ) {
      return true;
    }
    for (const value of Object.values(record)) {
      if (typeof value === 'object' && value !== null) {
        stack.push({ value, depth: current.depth + 1 });
      }
    }
  }
  return false;
}

export class RpcRequestScheduler {
  readonly minimumIntervalMs: number;
  private nextRequestAt = 0;
  private tail: Promise<void> = Promise.resolve();

  constructor(
    minimumIntervalMs: number,
    private readonly now: () => number = Date.now,
    private readonly sleep: (milliseconds: number) => Promise<void> = (milliseconds) =>
      new Promise((resolve) => setTimeout(resolve, milliseconds)),
  ) {
    if (
      !Number.isSafeInteger(minimumIntervalMs)
      || minimumIntervalMs < 2_000
      || minimumIntervalMs > 24 * 60 * 60 * 1_000
    ) {
      throw new RangeError('RPC pacing interval must be between 2000 and 86400000 milliseconds');
    }
    this.minimumIntervalMs = minimumIntervalMs;
  }

  run<T>(request: () => Promise<T>): Promise<T> {
    const result = this.tail.then(async () => {
      const now = this.now();
      const requestAt = Math.max(now, this.nextRequestAt);
      if (requestAt > now) await this.sleep(requestAt - now);
      this.nextRequestAt = requestAt + this.minimumIntervalMs;
      try {
        return await request();
      } finally {
        this.nextRequestAt = Math.max(
          this.nextRequestAt,
          this.now() + this.minimumIntervalMs,
        );
      }
    });
    this.tail = result.then(() => undefined, () => undefined);
    return result;
  }
}
