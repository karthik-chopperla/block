import { Injectable, computed, signal } from '@angular/core';
import { BrowserProvider, Contract, ethers, isAddress, keccak256 } from 'ethers';
import contractMeta from '../../assets/PropertyProof.json';
import { environment } from '../../environments/environment';

const RPC_URL = environment.rpcUrl;
const EXPECTED_CHAIN_ID = environment.chainId;
const STORAGE_KEY = 'propertyproof.accounts';
const BACKEND_URL = environment.backendUrl;

export type Role = 'admin' | 'lawyer' | 'lawyer-pending' | 'citizen';

interface StoredAccount {
  email: string;
  address: string;
  encryptedJson: string;
}

export function validateContractNetwork(
  chainId: bigint,
  contractCode: string,
  contractAddress: string,
): void {
  if (chainId !== EXPECTED_CHAIN_ID) {
    throw new Error(
      `Unsupported network (chainId ${chainId}). Switch to local chainId ${EXPECTED_CHAIN_ID}.`,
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
    };
  }
}

@Injectable({ providedIn: 'root' })
export class AuthService {
  private _email = signal<string | null>(null);
  private _address = signal<string | null>(null);
  private _signer = signal<ethers.AbstractSigner | null>(null);
  private _error = signal<string | null>(null);
  private _busy = signal<boolean>(false);
  private _isLawyer = signal<boolean>(false);
  private _isAdmin = signal<boolean>(false);
  private _hasPendingLawyerApp = signal<boolean>(false);
  private _backendToken: string | null = null;
  private provider: ethers.Provider = new ethers.JsonRpcProvider(RPC_URL);

  readonly email = this._email.asReadonly();
  readonly error = this._error.asReadonly();
  readonly busy = this._busy.asReadonly();
  readonly address = this._address.asReadonly();
  readonly isLoggedIn = computed(() => this._signer() !== null);
  readonly isAdmin = this._isAdmin.asReadonly();
  readonly isLawyer = this._isLawyer.asReadonly();
  readonly hasPendingLawyerApp = this._hasPendingLawyerApp.asReadonly();

  readonly role = computed<Role>(() => {
    if (!this.isLoggedIn()) return 'citizen';
    if (this._isAdmin()) return 'admin';
    if (this._isLawyer()) return 'lawyer';
    if (this._hasPendingLawyerApp()) return 'lawyer-pending';
    return 'citizen';
  });

  clearError(): void {
    this._error.set(null);
  }

  async ensureNetwork(): Promise<void> {
    if (environment.production) {
      if (!RPC_URL.startsWith('https://') || RPC_URL.includes('example.invalid')) {
        throw new Error('Production RPC configuration is missing or insecure.');
      }
      if (!BACKEND_URL.startsWith('https://') || BACKEND_URL.includes('example.invalid')) {
        throw new Error('Production API configuration is missing or insecure.');
      }
    }
    const network = await this.provider.getNetwork();
    const address = (contractMeta as any).address as string;
    const code = await this.provider.getCode(address);
    validateContractIdentity(
      network.chainId,
      code,
      address,
      (contractMeta as any).expectedAddress as string,
      (contractMeta as any).runtimeBytecodeHash as string,
    );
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
      const signer = await browserProvider.getSigner();
      const address = await signer.getAddress();
      this.provider = browserProvider;
      await this.ensureNetwork();
      this._signer.set(signer);
      this._address.set(address);
      this._email.set(address);
      await this.refreshRole();
      await this.authenticateBackend();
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

      this._signer.set(wallet);
      this._address.set(wallet.address);
      this._email.set(email);
      await this.refreshRole();
      await this.authenticateBackend();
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
      this._signer.set(wallet);
      this._address.set(wallet.address);
      this._email.set(email);
      await this.refreshRole();
      await this.authenticateBackend();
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
    const backendToken = this._backendToken;
    this._backendToken = null;
    if (backendToken) {
      void fetch(`${BACKEND_URL}/api/auth/logout`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${backendToken}` },
      }).catch(() => undefined);
    }

    this._signer.set(null);
    this._address.set(null);
    this._email.set(null);
    this._error.set(null);
    this._isLawyer.set(false);
    this._isAdmin.set(false);
    this._hasPendingLawyerApp.set(false);
    this._backendToken = null;
  }

  getSigner(): ethers.AbstractSigner {
    const signer = this._signer();
    if (!signer) throw new Error('Not logged in.');
    return signer;
  }

  getProvider(): ethers.Provider {
    return this.provider;
  }

  getBackendToken(): string {
    if (!this._backendToken) throw new Error('Authenticate the wallet with the backend first.');
    return this._backendToken;
  }

  async authenticateBackend(): Promise<void> {
    const signer = this.getSigner();
    const address = this._address();
    if (!address) throw new Error('Wallet address unavailable.');

    const challengeResponse = await fetch(`${BACKEND_URL}/api/auth/challenge`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ address }),
    });
    if (!challengeResponse.ok) throw new Error('Failed to create wallet authentication challenge.');
    const challenge = await challengeResponse.json();
    const signature = await signer.signMessage(challenge.message);

    const verifyResponse = await fetch(`${BACKEND_URL}/api/auth/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ address, signature }),
    });
    if (!verifyResponse.ok) throw new Error('Wallet authentication failed.');
    const verified = await verifyResponse.json();
    this._backendToken = verified.token;
  }

  async refreshRole(): Promise<void> {
    const address = this._address();
    if (!address) {
      this._isLawyer.set(false);
      this._isAdmin.set(false);
      this._hasPendingLawyerApp.set(false);
      return;
    }

    await this.ensureNetwork();
    const contract = new Contract(
      (contractMeta as any).address,
      (contractMeta as any).abi,
      this.provider,
    );
    this._isAdmin.set(
      String(await contract['superAdmin']()).toLowerCase() === address.toLowerCase(),
    );
    this._isLawyer.set(Boolean(await contract['isLawyer'](address)));

    if (!this._backendToken) {
      this._hasPendingLawyerApp.set(false);
      return;
    }
    try {
      const response = await fetch(
        `${BACKEND_URL}/api/lawyer-applications/by-wallet/${address}`,
        { headers: { Authorization: `Bearer ${this._backendToken}` } },
      );
      if (response.ok) {
        const applications: { status: string }[] = await response.json();
        this._hasPendingLawyerApp.set(applications.some((app) => app.status === 'pending'));
      }
    } catch {
      this._hasPendingLawyerApp.set(false);
    }
  }

  private loadAccounts(): StoredAccount[] {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      return raw ? (JSON.parse(raw) as StoredAccount[]) : [];
    } catch {
      return [];
    }
  }
}
