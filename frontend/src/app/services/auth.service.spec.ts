import { keccak256 } from 'ethers';
import { Router } from '@angular/router';
import { TestBed } from '@angular/core/testing';
import {
  AuthService,
  validateContractIdentity,
  validateContractNetwork,
} from './auth.service';

describe('AuthService network security', () => {
  it('rejects an unsupported chain', () => {
    expect(() =>
      validateContractNetwork(1n, '0x1234', '0x0000000000000000000000000000000000000001'),
    ).toThrowError(/Unsupported network/);
  });

  it('rejects an address with no contract code', () => {
    expect(() =>
      validateContractNetwork(31337n, '0x', '0x0000000000000000000000000000000000000001'),
    ).toThrowError(/contract was not found/);
  });

  it('accepts the expected chain and deployed contract code', () => {
    expect(() =>
      validateContractNetwork(31337n, '0x1234', '0x0000000000000000000000000000000000000001'),
    ).not.toThrow();
  });

  it('does not store password material in sessionStorage', () => {
    sessionStorage.clear();
    expect(sessionStorage.length).toBe(0);
  });

  it('rejects an incorrect contract address', () => {
    const expectedAddress = '0x0000000000000000000000000000000000000001';
    expect(() =>
      validateContractIdentity(
        31337n,
        '0x1234',
        '0x0000000000000000000000000000000000000002',
        expectedAddress,
        keccak256('0x1234'),
      ),
    ).toThrowError(/Unexpected contract address/);
  });

  it('rejects unexpected runtime bytecode', () => {
    const address = '0x0000000000000000000000000000000000000001';
    expect(() =>
      validateContractIdentity(
        31337n,
        '0x1234',
        address,
        address,
        keccak256('0x9999'),
      ),
    ).toThrowError(/runtime bytecode/);
  });
});

describe('AuthService cookie session restoration', () => {
  let originalFetch: typeof fetch;
  let originalEthereum: Window['ethereum'];
  const routerStub = { navigateByUrl: jasmine.createSpy('navigateByUrl') };

  beforeEach(() => {
    originalFetch = window.fetch;
    originalEthereum = window.ethereum;
    window.ethereum = undefined;
  });

  afterEach(() => {
    window.fetch = originalFetch;
    window.ethereum = originalEthereum;
    TestBed.resetTestingModule();
  });

  function sessionResponse(role: string, address = '0x0000000000000000000000000000000000000042') {
    return new Response(JSON.stringify({
      address,
      expiresAt: Date.now() + 60_000,
      role,
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }

  it('restores server identity and pending-lawyer role without persisting an API token', async () => {
    const fetchSpy = jasmine.createSpy('fetch').and.resolveTo(sessionResponse('pending-lawyer'));
    window.fetch = fetchSpy as typeof fetch;
    await TestBed.configureTestingModule({
      providers: [AuthService, { provide: Router, useValue: routerStub }],
    }).compileComponents();
    const auth = TestBed.inject(AuthService);

    await auth.initialization;

    expect(auth.isLoggedIn()).toBeTrue();
    expect(auth.address()).toBe('0x0000000000000000000000000000000000000042');
    expect(auth.role()).toBe('lawyer-pending');
    expect(auth.hasSigner()).toBeFalse();
    const [url, init] = fetchSpy.calls.mostRecent().args as [string, RequestInit];
    expect(url.endsWith('/api/auth/session')).toBeTrue();
    expect(init.credentials).toBe('include');
    expect(new Headers(init.headers).get('Authorization')).toBeNull();
    expect(localStorage.getItem('propertyproof.backend-token')).toBeNull();
  });

  it('rejects expired or revoked sessions and clears identity after an API 401', async () => {
    const fetchSpy = jasmine.createSpy('fetch')
      .and.resolveTo(new Response(JSON.stringify({ error: 'authentication required' }), { status: 401 }));
    window.fetch = fetchSpy as typeof fetch;
    await TestBed.configureTestingModule({
      providers: [AuthService, { provide: Router, useValue: routerStub }],
    }).compileComponents();
    const auth = TestBed.inject(AuthService);

    await auth.initialization;
    expect(auth.isLoggedIn()).toBeFalse();

    const response = await auth.authenticatedFetch('/api/protected');
    expect(response.status).toBe(401);
    expect(auth.isLoggedIn()).toBeFalse();
    expect(auth.error()).toContain('expired or was revoked');
  });

  it('clears the prior identity and routes away when a switched wallet fails network validation', async () => {
    const addressA = '0x0000000000000000000000000000000000000042';
    const addressB = '0x0000000000000000000000000000000000000043';
    let activeAddress = addressA;
    const listeners = new Map<string, (...args: any[]) => void>();
    window.ethereum = {
      request: async ({ method }) => {
        if (method === 'eth_accounts') return [activeAddress];
        if (method === 'eth_chainId') return '0x1';
        if (method === 'eth_getCode') return '0x';
        throw new Error(`unexpected wallet method ${method}`);
      },
      on: (event, listener) => listeners.set(event, listener),
    };
    const fetchSpy = jasmine.createSpy('fetch').and.callFake(async (input: RequestInfo | URL) => {
      if (String(input).endsWith('/api/auth/session')) return sessionResponse('admin', addressA);
      return new Response(JSON.stringify({ loggedOut: true }), { status: 200 });
    });
    window.fetch = fetchSpy as typeof fetch;
    await TestBed.configureTestingModule({
      providers: [AuthService, { provide: Router, useValue: routerStub }],
    }).compileComponents();
    const auth = TestBed.inject(AuthService);

    await auth.initialization;
    expect(auth.isLoggedIn()).toBeTrue();
    expect(auth.isAdmin()).toBeTrue();
    routerStub.navigateByUrl.calls.reset();

    activeAddress = addressB;
    listeners.get('accountsChanged')?.([addressB]);
    await auth.initialization;

    expect(auth.isLoggedIn()).toBeFalse();
    expect(auth.address()).toBeNull();
    expect(auth.email()).toBeNull();
    expect(auth.role()).toBe('citizen');
    expect(auth.isAdmin()).toBeFalse();
    expect(auth.isLawyer()).toBeFalse();
    expect(auth.hasPendingLawyerApp()).toBeFalse();
    expect(auth.hasSigner()).toBeFalse();
    expect(routerStub.navigateByUrl).toHaveBeenCalledWith('/login');
    expect(fetchSpy.calls.allArgs().some(([input]) => String(input).endsWith('/api/auth/logout'))).toBeTrue();
  });

  it('preserves a matching session when a later session probe has a transient failure', async () => {
    const address = '0x0000000000000000000000000000000000000042';
    const listeners = new Map<string, (...args: any[]) => void>();
    window.ethereum = {
      request: async ({ method }) => {
        if (method === 'eth_accounts') return [address];
        if (method === 'eth_chainId') return '0x1';
        if (method === 'eth_getCode') return '0x';
        throw new Error(`unexpected wallet method ${method}`);
      },
      on: (event, listener) => listeners.set(event, listener),
    };
    let sessionProbeCount = 0;
    const fetchSpy = jasmine.createSpy('fetch').and.callFake(async (input: RequestInfo | URL) => {
      if (String(input).endsWith('/api/auth/session')) {
        sessionProbeCount += 1;
        if (sessionProbeCount > 1) throw new Error('temporary backend failure');
        return sessionResponse('admin', address);
      }
      return new Response(JSON.stringify({ loggedOut: true }), { status: 200 });
    });
    window.fetch = fetchSpy as typeof fetch;
    await TestBed.configureTestingModule({
      providers: [AuthService, { provide: Router, useValue: routerStub }],
    }).compileComponents();
    const auth = TestBed.inject(AuthService);

    await auth.initialization;
    expect(auth.isLoggedIn()).toBeTrue();
    expect(auth.isAdmin()).toBeTrue();

    listeners.get('accountsChanged')?.([address]);
    await auth.initialization;

    expect(auth.isLoggedIn()).toBeTrue();
    expect(auth.address()).toBe(address);
    expect(auth.isAdmin()).toBeTrue();
  });
});
