import { Injectable, signal } from '@angular/core';
import contractMeta from '../../assets/PropertyProof.json';
import { environment } from '../../environments/environment';
import { NetworkIdentityStatus, inspectNetworkIdentity } from '../shared/network-identity';
import { RateLimitedJsonRpcProvider } from './rate-limited-json-rpc-provider';

const VERIFIED_STATUS_CACHE_MS = 5 * 60_000;

export function hasFreshVerifiedNetworkStatus(
  status: NetworkIdentityStatus,
  verifiedAt: number,
  now: number,
): boolean {
  const age = now - verifiedAt;
  return status.kind === 'verified' && verifiedAt > 0 && age >= 0 && age < VERIFIED_STATUS_CACHE_MS;
}

@Injectable({ providedIn: 'root' })
export class NetworkStatusService {
  private readonly _status = signal<NetworkIdentityStatus>({ kind: 'checking' });
  readonly status = this._status.asReadonly();
  readonly provider = new RateLimitedJsonRpcProvider(
    environment.rpcUrl,
    environment.rpcMinIntervalMs,
  );
  private verification: Promise<NetworkIdentityStatus> | null = null;
  private verifiedAt = 0;

  refresh(): Promise<NetworkIdentityStatus> {
    if (this.verification) return this.verification;
    const currentStatus = this._status();
    if (hasFreshVerifiedNetworkStatus(currentStatus, this.verifiedAt, Date.now())) {
      return Promise.resolve(currentStatus);
    }
    this._status.set({ kind: 'checking' });
    this.verification = inspectNetworkIdentity({
      expectedChainId: environment.chainId,
      networkName: environment.networkName,
      contractAddress: contractMeta.address,
      expectedContractAddress: contractMeta.expectedAddress,
      contractChainId: contractMeta.chainId,
      runtimeBytecodeHash: contractMeta.runtimeBytecodeHash,
    }, this.provider)
      .then((status) => {
        this._status.set(status);
        this.verifiedAt = status.kind === 'verified' ? Date.now() : 0;
        return status;
      })
      .catch(() => {
        const status: NetworkIdentityStatus = { kind: 'unavailable' };
        this._status.set(status);
        this.verifiedAt = 0;
        return status;
      })
      .finally(() => {
        this.verification = null;
      });
    return this.verification;
  }
}
