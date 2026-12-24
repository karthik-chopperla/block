import { TestBed } from '@angular/core/testing';
import { AuthService } from './auth.service';
import { PropertyService } from './property.service';

describe('PropertyService', () => {
  let originalFetch: typeof fetch;

  beforeEach(() => {
    originalFetch = window.fetch;
  });

  afterEach(() => {
    window.fetch = originalFetch;
  });

  it('reconciles a confirmed property transaction through the authenticated backend', async () => {
    window.fetch = jasmine.createSpy('fetch').and.resolveTo(new Response(
      JSON.stringify({ status: 'confirmed', transactionHash: `0x${'a'.repeat(64)}` }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    )) as typeof fetch;

    await TestBed.configureTestingModule({
      providers: [
        PropertyService,
        {
          provide: AuthService,
          useValue: {
            authenticatedFetch: (input: RequestInfo | URL, init?: RequestInit) =>
              window.fetch(input, { ...init, credentials: 'include' }),
          },
        },
      ],
    }).compileComponents();
    const service = TestBed.inject(PropertyService);

    const result = await service.reconcileTransaction(
      `0x${'a'.repeat(64)}`,
      'PLOT-TEST',
      'register',
    );

    expect(result.status).toBe('confirmed');
    const [url, init] = (window.fetch as jasmine.Spy).calls.mostRecent().args;
    expect(String(url)).toContain('/api/properties/transactions/');
    expect(init.method).toBe('POST');
    expect(new Headers(init.headers).get('Authorization')).toBeNull();
    expect(init.credentials).toBe('include');
  });

  it('loads pending transaction status through the authenticated backend', async () => {
    window.fetch = jasmine.createSpy('fetch').and.resolveTo(new Response(
      JSON.stringify({
        transactionHash: `0x${'b'.repeat(64)}`,
        propertyId: 'PLOT-TEST',
        operation: 'amend',
        status: 'pending',
        blockNumber: null,
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    )) as typeof fetch;

    await TestBed.configureTestingModule({
      providers: [
        PropertyService,
        {
          provide: AuthService,
          useValue: {
            authenticatedFetch: (input: RequestInfo | URL, init?: RequestInit) =>
              window.fetch(input, { ...init, credentials: 'include' }),
          },
        },
      ],
    }).compileComponents();
    const service = TestBed.inject(PropertyService);

    const result = await service.getTransaction(`0x${'b'.repeat(64)}`);

    expect(result.status).toBe('pending');
  });
});
