import { FetchRequest, JsonRpcPayload, JsonRpcProvider, JsonRpcResult } from 'ethers';
import {
  calculateRpcRetryDelayMs,
  isRpcRateLimitResponse,
  parseRetryAfterMs,
  RpcRequestScheduler,
} from './rpc-pacing';

const MAX_RPC_RETRIES = 3;
const MAX_RETRY_AFTER_MS = 5 * 60_000;

export class RateLimitedJsonRpcProvider extends JsonRpcProvider {
  private readonly scheduler: RpcRequestScheduler;

  constructor(url: string, minimumIntervalMs: number) {
    const scheduler = new RpcRequestScheduler(minimumIntervalMs);
    const request = new FetchRequest(url);
    request.timeout = 20 * 60_000;
    request.setThrottleParams({ maxAttempts: MAX_RPC_RETRIES + 1 });
    request.retryFunc = async () => false;
    let retryAttempt = 0;
    request.processFunc = async (_request, response) => {
      if (response.statusCode !== 429) {
        let body: unknown;
        try {
          body = response.bodyJson;
        } catch {
          retryAttempt = 0;
          return response;
        }
        if (!isRpcRateLimitResponse(response.statusCode, body)) {
          retryAttempt = 0;
          return response;
        }
      }

      const retryAfter = parseRetryAfterMs(response.headers['retry-after']);
      if (retryAfter !== null && retryAfter > MAX_RETRY_AFTER_MS) return response;
      const delay = calculateRpcRetryDelayMs(
        retryAfter,
        scheduler.minimumIntervalMs,
        retryAttempt++,
      );
      return response.throwThrottleError('RPC provider rate limited', delay);
    };
    super(request, undefined, { batchMaxCount: 1, batchStallTime: 0 });
    this.scheduler = scheduler;
  }

  override _send(
    payload: JsonRpcPayload | JsonRpcPayload[],
  ): Promise<JsonRpcResult[]> {
    return this.scheduler.run(() => super._send(payload));
  }
}
