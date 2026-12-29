import {
  FetchRequest,
  JsonRpcPayload,
  JsonRpcProvider,
  JsonRpcResult,
} from 'ethers';
import type { Networkish } from 'ethers';
import {
  calculateRpcRetryDelayMs,
  isRpcRateLimitResponse,
  parseRetryAfterMs,
  RpcRequestScheduler,
} from './rpc-pacing';
import {
  estimateRpcRequestCharge,
  RpcRequestCharge,
  RPC_MAX_ATTEMPTS,
} from './rpc-quota';

const MAX_RETRY_AFTER_MS = 5 * 60_000;

export type SharedRpcRequestGate = <T>(
  charge: RpcRequestCharge,
  request: () => Promise<T>,
) => Promise<T>;

export class RateLimitedJsonRpcProvider extends JsonRpcProvider {
  private readonly scheduler: RpcRequestScheduler;
  private readonly sharedRequestGate?: SharedRpcRequestGate;

  constructor(
    url: string,
    minimumIntervalMs: number,
    sharedRequestGate?: SharedRpcRequestGate,
    network?: Networkish,
    requestTimeoutMs = 20 * 60_000,
  ) {
    if (!Number.isSafeInteger(requestTimeoutMs) || requestTimeoutMs < 1) {
      throw new Error('RPC request timeout must be a positive safe integer');
    }
    const scheduler = new RpcRequestScheduler(minimumIntervalMs);
    const request = new FetchRequest(url);
    request.timeout = requestTimeoutMs;
    request.setThrottleParams({ maxAttempts: RPC_MAX_ATTEMPTS });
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
      if (retryAfter !== null && retryAfter > MAX_RETRY_AFTER_MS) {
        retryAttempt = 0;
        return response;
      }
      const delay = calculateRpcRetryDelayMs(
        retryAfter,
        scheduler.minimumIntervalMs,
        retryAttempt++,
      );
      return response.throwThrottleError('RPC provider rate limited', delay);
    };
    super(request, network, {
      batchMaxCount: 1,
      batchStallTime: 0,
      ...(network !== undefined ? { staticNetwork: true } : {}),
    });
    this.scheduler = scheduler;
    this.sharedRequestGate = sharedRequestGate;
  }

  override _send(
    payload: JsonRpcPayload | JsonRpcPayload[],
  ): Promise<JsonRpcResult[]> {
    return this.scheduler.run(() => {
      const methods = Array.isArray(payload)
        ? payload.map((entry) => entry.method)
        : [payload.method];
      const charge = estimateRpcRequestCharge(methods);
      const request = () => super._send(payload);
      return this.sharedRequestGate
        ? this.sharedRequestGate(charge, request)
        : request();
    });
  }
}
