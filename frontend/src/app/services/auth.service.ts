import { Injectable, computed, inject, signal } from '@angular/core';
import { Router } from '@angular/router';
import { BrowserProvider, ethers, isAddress, keccak256 } from 'ethers';
import contractMeta from '../../assets/PropertyProof.json';
import { environment } from '../../environments/environment';
import { NetworkStatusService } from './network-status.service';

const RPC_URL = environment.rpcUrl;
const EXPECTED_CHAIN_ID = environment.chainId;
const STORAGE_KEY = 'propertyproof.accounts';
const BACKEND_URL = environment.backendUrl;

export type Role = 'admin' | 'lawyer' | 'lawyer-pending' | 'citizen';
type BackendRole = 'admin' | 'lawyer' | 'pending-lawyer' | 'citizen';

interface StoredAccount {
  email: string;
  address: string;
  encryptedJson: string;
}

interface BackendSession {
  address: string;
  expiresAt: number;
  role: BackendRole;
}

export function validateContractNetwork(
  chainId: bigint,
  contractCode: string,
  contractAddress: string,
): void {
  if (chainId !== EXPECTED_CHAIN_ID) {
    throw new Error(
      `Unsupported network (chainId ${chainId}). Switch to configured chainId ${EXPECTED_CHAIN_ID}.`,
    );
  }
  if (!contractCode || contractCode === '0x') {
    throw new Error(`PropertyProof contract was not found at ${contractAddress}.`);
  }
}

export function validateContractIdentity(
  chainId: bigint,
  contractCode: string,
  actualAddress: string,
  expectedAddress: string,
  expectedRuntimeBytecodeHash: string,
): void {
  validateContractNetwork(chainId, contractCode, actualAddress);
  if (!isAddress(actualAddress) || !isAddress(expectedAddress)) {
    throw new Error('The configured contract address is invalid.');
  }
  if (actualAddress.toLowerCase() !== expectedAddress.toLowerCase()) {
    throw new Error(`Unexpected contract address ${actualAddress}.`);
  }
  if (!expectedRuntimeBytecodeHash) {
    throw new Error('Trusted contract runtime identity is missing.');
  }
  const actualHash = keccak256(contractCode);
  if (actualHash.toLowerCase() !== expectedRuntimeBytecodeHash.toLowerCase()) {
    throw new Error('Deployed contract runtime bytecode does not match the trusted identity.');
  }
}

declare global {
  interface Window {
    ethereum?: {
      request(args: { method: string; params?: unknown[] }): Promise<unknown>;
      on?(event: string, listener: (...args: any[]) => void): void;
    };
    __propertyProofAuthForTests?: AuthService;
    __propertyProofAuthDebugForTests?: Array<{ action: string; address?: string | null; signer: boolean }>;
  }
}

@Injectable({ providedIn: 'root' })
export class AuthService {
  private router = inject(Router, { optional: true });
  private readonly networkStatus = inject(NetworkStatusService);
  private _email = signal<string | null>(null);
  private _address = signal<string | null>(null);
  private _signer = signal<ethers.AbstractSigner | null>(null);
  private _sessionAuthenticated = signal(false);
  private _error = signal<string | null>(null);
  private _busy = signal<boolean>(false);
  private _isLawyer = signal<boolean>(false);
  private _isAdmin = signal<boolean>(false);
  private _hasPendingLawyerApp = signal<boolean>(false);
  private provider: ethers.Provider = this.networkStatus.provider;
  private _initialization: Promise<void> = Promise.resolve();
  private walletRestoreInFlight: Promise<void> | null = null;
  private restoreGeneration = 0;
  private autoRestoreEnabled = true;
  private pendingWalletChange = false;

  readonly email = this._email.asReadonly();
  readonly error = this._error.asReadonly();
  readonly busy = this._busy.asReadonly();
  readonly address = this._address.asReadonly();
  readonly isLoggedIn = this._sessionAuthenticated.asReadonly();
  readonly hasSigner = computed(() => this._signer() !== null);
  readonly isAdmin = this._isAdmin.asReadonly();
  readonly isLawyer = this._isLawyer.asReadonly();
  readonly hasPendingLawyerApp = this._hasPendingLawyerApp.asReadonly();

  get initialization(): Promise<void> {
    return this._initialization;
  }

  readonly role = computed<Role>(() => {
    if (!this.isLoggedIn()) return 'citizen';
    if (this._isAdmin()) return 'admin';
    if (this._isLawyer()) return 'lawyer';
    if (this._hasPendingLawyerApp()) return 'lawyer-pending';
    return 'citizen';
  });

  constructor() {
    if (typeof window !== 'undefined' && !environment.production) {
      window.__propertyProofAuthForTests = this;
      window.__propertyProofAuthDebugForTests = [];
    }
    const ethereum = typeof window !== 'undefined' ? window.ethereum : undefined;
    this._initialization = this.scheduleSessionRestore();
    if (ethereum?.on) {
      ethereum.on('accountsChanged', (accounts: unknown) => {
        if (
          !Array.isArray(accounts)
          || accounts.length === 0
          || typeof accounts[0] !== 'string'
          || !isAddress(accounts[0])
        ) {
          this.logout();
          return;
        }
        const nextAddress = ethers.getAddress(accounts[0]).toLowerCase();
        const currentAddress = this._address();
        if (
          this._sessionAuthenticated()
          && currentAddress
          && currentAddress.toLowerCase() !== nextAddress
        ) {
          void this.restoreAfterWalletSwitch();
          return;
        }
        void this.scheduleSessionRestore();
      });
      ethereum.on('disconnect', () => this.logout());
      ethereum.on('chainChanged', () => {
        this._signer.set(null);
        void this.scheduleSessionRestore();
      });
    }
  }

  private scheduleSessionRestore(): Promise<void> {
    this.restoreGeneration += 1;
    this.autoRestoreEnabled = true;
    this._error.set(null);
    if (this.walletRestoreInFlight) return this.walletRestoreInFlight;

    const restore = this.drainSessionRestoreQueue();
    this.walletRestoreInFlight = restore;
    this._initialization = restore;
    void restore.finally(() => {
      if (this.walletRestoreInFlight === restore) this.walletRestoreInFlight = null;
    });
    return restore;
  }

  private async drainSessionRestoreQueue(): Promise<void> {
    let completedGeneration = -1;
    while (completedGeneration !== this.restoreGeneration) {
      const generation = this.restoreGeneration;
      completedGeneration = generation;
      if (this.autoRestoreEnabled) await this.restoreSession(generation);
    }
  }

  private async restoreAfterWalletSwitch(): Promise<void> {
    this.restoreGeneration += 1;
    this.autoRestoreEnabled = false;
    this.pendingWalletChange = true;
    this.clearLocalSession();
    this._error.set(null);
    const generation = this.restoreGeneration;
    const previousRestore = this.walletRestoreInFlight;
    const restore = (async () => {
      if (!await this.revokeCookieSession()) {
        if (this.isCurrentRestore(generation)) {
          this._error.set('The previous wallet session could not be revoked.');
          this.failPendingWalletChange();
        }
        return;
      }
      if (previousRestore) await previousRestore.catch(() => undefined);
      if (!this.isCurrentRestore(generation)) return;
      if (this.walletRestoreInFlight === previousRestore) {
        this.walletRestoreInFlight = null;
      }
      this.autoRestoreEnabled = true;
      await this.scheduleSessionRestore();
    })();
    this._initialization = restore;
    await restore;
  }

  private async restoreSession(generation: number): Promise<void> {
    let session: BackendSession | null;
    let previousSessionRevoked = false;
    try {
      session = await this.probeBackendSession();
    } catch (error) {
      if (this.isCurrentRestore(generation)) {
        if (this.pendingWalletChange) this.failPendingWalletChange();
        this._error.set(this.errorMessage(error, 'Could not restore the server session.'));
      }
      return;
    }
    if (!this.isCurrentRestore(generation)) return;

    const ethereum = typeof window !== 'undefined' ? window.ethereum : undefined;
    if (!ethereum) {
      if (session) {
        const existingSigner = this._signer();
        if (existingSigner) {
          try {
            const signerAddress = (await existingSigner.getAddress()).toLowerCase();
            if (signerAddress === session.address.toLowerCase()) {
              this.acceptSession(session, existingSigner, null);
              return;
            }
          } catch {}
        }
        this.acceptSession(session, null, null);
      }
      return;
    }

    const browserProvider = new BrowserProvider(ethereum as any);
    let accounts: unknown;
    try {
      accounts = await browserProvider.send('eth_accounts', []);
    } catch (error) {
      if (this.isCurrentRestore(generation)) {
        if (this.pendingWalletChange) this.failPendingWalletChange();
        else if (session) this.acceptSession(session, this._signer(), null);
        this._error.set(this.errorMessage(error, 'Wallet is unavailable; restored access is read-only.'));
      }
      return;
    }
    if (!this.isCurrentRestore(generation)) return;
    const walletAddress = Array.isArray(accounts) && accounts.length > 0
      && typeof accounts[0] === 'string' && isAddress(accounts[0])
      ? ethers.getAddress(accounts[0]).toLowerCase()
      : null;
    if (!walletAddress) {
      if (this.pendingWalletChange) this.failPendingWalletChange();
      else if (session) this.acceptSession(session, this._signer(), null);
      return;
    }

    if (session && session.address.toLowerCase() !== walletAddress) {
      this.clearLocalSession();
      const revoked = await this.revokeCookieSession();
      if (!this.isCurrentRestore(generation)) return;
      if (!revoked) {
        this._error.set('The previous wallet session could not be revoked.');
        this.failPendingWalletChange();
        return;
      }
      session = null;
      previousSessionRevoked = true;
    }

    let signer: ethers.AbstractSigner;
    try {
      signer = await browserProvider.getSigner(walletAddress);
      await this.validateContractProvider(browserProvider);
    } catch (error) {
      if (this.isCurrentRestore(generation)) {
        if (session) this.acceptSession(session, null, null);
        else if (previousSessionRevoked || this.pendingWalletChange) {
          this.failPendingWalletChange();
        }
        this._error.set(this.errorMessage(error, 'Wallet is locked or on an unsupported network.'));
      }
      return;
    }
    if (!this.isCurrentRestore(generation)) return;

    if (session) {
      this.provider = browserProvider;
      this.acceptSession(
        session,
        signer instanceof ethers.NonceManager
          ? signer
          : new ethers.NonceManager(signer as ethers.Signer),
        walletAddress,
      );
      return;
    }

    try {
      await this.authenticateWallet(signer, walletAddress, browserProvider, walletAddress, generation);
    } catch (error) {
      if (this.isCurrentRestore(generation)) {
        this.clearLocalSession();
        this._error.set(this.errorMessage(error, 'Wallet authentication could not be restored.'));
        if (previousSessionRevoked || this.pendingWalletChange) this.failPendingWalletChange();
      }
    }
  }

  clearError(): void {
    this._error.set(null);
  }

  private async validateContractProvider(provider: ethers.Provider): Promise<void> {
    if (environment.production) {
      if (!RPC_URL.startsWith('https://') || RPC_URL.includes('example.invalid')) {
        throw new Error('Production RPC configuration is missing or insecure.');
      }
      if (!BACKEND_URL.startsWith('https://') || BACKEND_URL.includes('example.invalid')) {
        throw new Error('Production API configuration is missing or insecure.');
      }
    }
    const configuredNetwork = await this.networkStatus.refresh();
    if (configuredNetwork.kind !== 'verified') {
      throw new Error('Configured RPC network and trusted contract could not be verified.');
    }
    const network = await provider.getNetwork();
    const address = (contractMeta as any).address as string;
    const code = await provider.getCode(address);
    validateContractIdentity(
      network.chainId,
      code,
      address,
      (contractMeta as any).expectedAddress as string,
      (contractMeta as any).runtimeBytecodeHash as string,
    );
  }

  async ensureNetwork(): Promise<void> {
    await this.validateContractProvider(this.provider);
  }

  async connectExternalWallet(): Promise<void> {
    this._busy.set(true);
    this._error.set(null);
    try {
      if (!window.ethereum) {
        throw new Error('No Ethereum wallet found. Install a browser wallet or unlock a local account.');
      }
      const browserProvider = new BrowserProvider(window.ethereum as any);
      await browserProvider.send('eth_requestAccounts', []);
      await this.scheduleSessionRestore();
      if (!this.isLoggedIn()) {
        throw new Error(this._error() ?? 'Wallet session could not be restored.');
      }
    } finally {
      this._busy.set(false);
    }
  }

  isAdminEmail(email: string): boolean {
    return this._isAdmin() && email.trim().toLowerCase() === this._address()?.toLowerCase();
  }

  emailIsRegistered(email: string): boolean {
    return this.loadAccounts().some((a) => a.email === email.trim().toLowerCase());
  }

  async signup(rawEmail: string, password: string): Promise<void> {
    const email = rawEmail.trim().toLowerCase();
    if (!email || !password) throw new Error('Email and password are required.');
    if (password.length < 12) throw new Error('Password must be at least 12 characters.');

    const accounts = this.loadAccounts();
    if (accounts.find((a) => a.email === email)) {
      throw new Error('An account with that email already exists. Log in instead.');
    }

    this._busy.set(true);
    this._error.set(null);
    try {
      await this.ensureNetwork();
      const wallet = ethers.Wallet.createRandom().connect(this.provider);
      const encryptedJson = await wallet.encrypt(password);
      accounts.push({ email, address: wallet.address, encryptedJson });
      localStorage.setItem(STORAGE_KEY, JSON.stringify(accounts));
      const generation = await this.startExplicitAuthentication();
      await this.authenticateWallet(wallet, wallet.address, this.provider, email, generation);
    } finally {
      this._busy.set(false);
    }
  }

  async login(rawEmail: string, password: string): Promise<void> {
    const email = rawEmail.trim().toLowerCase();
    if (!email || !password) throw new Error('Email and password are required.');

    const account = this.loadAccounts().find((a) => a.email === email);
    if (!account) throw new Error('No account with that email. Sign up first.');

    this._busy.set(true);
    this._error.set(null);
    try {
      await this.ensureNetwork();
      const decrypted = await ethers.Wallet.fromEncryptedJson(account.encryptedJson, password);
      const wallet = new ethers.Wallet(decrypted.privateKey, this.provider);
      const generation = await this.startExplicitAuthentication();
      await this.authenticateWallet(wallet, wallet.address, this.provider, email, generation);
    } catch (e: any) {
      if (e?.message?.includes('invalid password')) {
        throw new Error('Incorrect password.');
      }
      throw e;
    } finally {
      this._busy.set(false);
    }
  }

  logout(): void {
    this.restoreGeneration += 1;
    this.autoRestoreEnabled = false;
    this.pendingWalletChange = false;
    this.clearLocalSession();
    this._error.set(null);
    void this.revokeCookieSession();
  }

  getSigner(): ethers.AbstractSigner {
    const signer = this._signer();
    if (!signer) throw new Error('Unlock or connect your wallet to sign transactions.');
    return signer;
  }

  getProvider(): ethers.Provider {
    return this.provider;
  }

  async authenticatedFetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
    const response = await fetch(input, { ...init, credentials: 'include' });
    if (response.status === 401) {
      this.restoreGeneration += 1;
      this.autoRestoreEnabled = false;
      this.clearLocalSession();
      this._error.set('Your session expired or was revoked. Sign in again.');
      void this.router?.navigateByUrl('/login');
    }
    return response;
  }

  private async authenticateWallet(
    signer: ethers.AbstractSigner,
    address: string,
    provider: ethers.Provider,
    email: string,
    generation: number,
  ): Promise<void> {
    await this.validateContractProvider(provider);
    const signingSession = signer instanceof ethers.NonceManager
      ? signer
      : new ethers.NonceManager(signer as ethers.Signer);
    const normalizedAddress = ethers.getAddress(address).toLowerCase();
    const challengeResponse = await fetch(`${BACKEND_URL}/api/auth/challenge`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ address: normalizedAddress }),
    });
    if (!challengeResponse.ok) throw new Error('Failed to create wallet authentication challenge.');
    const challenge = await challengeResponse.json() as { message?: unknown };
    if (typeof challenge.message !== 'string' || !challenge.message) {
      throw new Error('Backend authentication challenge was invalid.');
    }
    const signature = await signingSession.signMessage(challenge.message);
    const verifyResponse = await fetch(`${BACKEND_URL}/api/auth/verify`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ address: normalizedAddress, signature }),
    });
    if (!verifyResponse.ok) throw new Error('Wallet authentication failed.');
    if (!this.isCurrentRestore(generation)) {
      await this.revokeCookieSession();
      return;
    }
    const session = await this.probeBackendSession();
    if (!session || session.address.toLowerCase() !== normalizedAddress) {
      throw new Error('Backend session address did not match the signing wallet.');
    }
    if (!this.isCurrentRestore(generation)) {
      await this.revokeCookieSession();
      return;
    }
    this.provider = provider;
    this.acceptSession(session, signingSession, email);
  }

  async refreshRole(): Promise<void> {
    const address = this._address();
    if (!address) {
      return;
    }
    const session = await this.probeBackendSession();
    if (!session || session.address.toLowerCase() !== address.toLowerCase()) {
      this.invalidateSession();
      throw new Error('Session expired or no longer matches the active wallet.');
    }
    this.applyServerRole(session.role);
  }

  private async probeBackendSession(): Promise<BackendSession | null> {
    const response = await fetch(`${BACKEND_URL}/api/auth/session`, {
      credentials: 'include',
    });
    if (response.status === 401) return null;
    if (!response.ok) throw new Error(`Session lookup failed (${response.status}).`);
    const value = await response.json() as Partial<BackendSession>;
    if (
      typeof value.address !== 'string'
      || !isAddress(value.address)
      || !Number.isSafeInteger(value.expiresAt)
      || Number(value.expiresAt) <= Date.now()
      || !['admin', 'lawyer', 'pending-lawyer', 'citizen'].includes(String(value.role))
    ) {
      throw new Error('Backend returned an invalid session.');
    }
    return {
      address: ethers.getAddress(value.address).toLowerCase(),
      expiresAt: Number(value.expiresAt),
      role: value.role as BackendRole,
    };
  }

  private acceptSession(
    session: BackendSession,
    signer: ethers.AbstractSigner | null,
    email: string | null,
  ): void {
    this.pendingWalletChange = false;
    this._sessionAuthenticated.set(true);
    this._address.set(session.address);
    this._email.set(email ?? session.address);
    this._signer.set(signer);
    if (typeof window !== 'undefined') {
      window.__propertyProofAuthDebugForTests?.push({
        action: 'accept',
        address: session.address,
        signer: signer !== null,
      });
    }
    this.applyServerRole(session.role);
  }

  private applyServerRole(role: BackendRole): void {
    this._isAdmin.set(role === 'admin');
    this._isLawyer.set(role === 'lawyer');
    this._hasPendingLawyerApp.set(role === 'pending-lawyer');
  }

  private clearLocalSession(): void {
    this._sessionAuthenticated.set(false);
    this._signer.set(null);
    this.provider = this.networkStatus.provider;
    this._address.set(null);
    this._email.set(null);
    if (typeof window !== 'undefined') {
      window.__propertyProofAuthDebugForTests?.push({
        action: 'clear',
        address: null,
        signer: false,
      });
    }
    this._isLawyer.set(false);
    this._isAdmin.set(false);
    this._hasPendingLawyerApp.set(false);
  }

  private failPendingWalletChange(): void {
    this.pendingWalletChange = false;
    this.clearLocalSession();
    void this.router?.navigateByUrl('/login');
  }

  private invalidateSession(): void {
    this.restoreGeneration += 1;
    this.autoRestoreEnabled = false;
    this.pendingWalletChange = false;
    this.clearLocalSession();
  }

  private async startExplicitAuthentication(): Promise<number> {
    this.restoreGeneration += 1;
    this.autoRestoreEnabled = false;
    this.pendingWalletChange = false;
    this.clearLocalSession();
    this._error.set(null);
    await this.revokeCookieSession();
    return this.restoreGeneration;
  }

  private isCurrentRestore(generation: number): boolean {
    return this.restoreGeneration === generation;
  }

  private async revokeCookieSession(): Promise<boolean> {
    try {
      const response = await fetch(`${BACKEND_URL}/api/auth/logout`, {
        method: 'POST',
        credentials: 'include',
      });
      return response.ok;
    } catch {
      return false;
    }
  }

  private errorMessage(error: unknown, fallback: string): string {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 4001) {
      return 'Wallet signature or connection request was rejected.';
    }
    if (error instanceof Error && error.message) return error.message;
    return fallback;
  }

  private loadAccounts(): StoredAccount[] {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return [];
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      return parsed.filter((account): account is StoredAccount =>
        typeof account === 'object'
        && account !== null
        && 'email' in account
        && typeof account.email === 'string'
        && 'address' in account
        && typeof account.address === 'string'
        && isAddress(account.address)
        && 'encryptedJson' in account
        && typeof account.encryptedJson === 'string',
      );
    } catch {
      return [];
    }
  }
}
