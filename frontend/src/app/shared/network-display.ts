import { NetworkIdentityStatus } from './network-identity';

export function formatNetworkDisplay(status: NetworkIdentityStatus): string {
  switch (status.kind) {
    case 'checking':
      return 'Checking network…';
    case 'unavailable':
      return 'Network unavailable';
    case 'unexpected':
      return `Unexpected network (chainId ${status.actualChainId})`;
    case 'verified':
      return `chainId ${status.chainId} · ${status.networkName}`;
  }
}
