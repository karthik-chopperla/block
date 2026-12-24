import { TestBed } from '@angular/core/testing';
import { FileService } from './file.service';
import { AuthService } from './auth.service';

describe('FileService download URL lifecycle', () => {
  let originalFetch: typeof fetch;

  beforeEach(() => {
    originalFetch = window.fetch;
  });

  afterEach(() => {
    window.fetch = originalFetch;
    jasmine.clock().uninstall();
  });

  it('initiates download before deferred Blob URL cleanup', async () => {
    jasmine.clock().install();
    const blob = new Blob(['%PDF-'], { type: 'application/pdf' });
    window.fetch = jasmine.createSpy('fetch').and.resolveTo(new Response(blob, {
      status: 200,
      headers: { 'Content-Type': 'application/pdf' },
    })) as typeof fetch;

    const createObjectUrl = spyOn(URL, 'createObjectURL').and.returnValue('blob:test-download');
    const revokeObjectUrl = spyOn(URL, 'revokeObjectURL');
    const click = spyOn(HTMLAnchorElement.prototype, 'click');

    await TestBed.configureTestingModule({
      providers: [
        FileService,
        {
          provide: AuthService,
          useValue: {
            authenticatedFetch: (input: RequestInfo | URL, init?: RequestInit) =>
              window.fetch(input, { ...init, credentials: 'include' }),
          },
        },
      ],
    }).compileComponents();
    const service = TestBed.inject(FileService);

    await service.download('document-test-id');

    expect(createObjectUrl).toHaveBeenCalled();
    expect(click).toHaveBeenCalled();
    expect(revokeObjectUrl).not.toHaveBeenCalled();

    jasmine.clock().tick(1_000);

    expect(revokeObjectUrl).toHaveBeenCalledOnceWith('blob:test-download');
  });

  it('rejects incomplete PDFs before making an upload request', async () => {
    const fetchSpy = jasmine.createSpy('fetch');
    window.fetch = fetchSpy as typeof fetch;
    await TestBed.configureTestingModule({
      providers: [
        FileService,
        {
          provide: AuthService,
          useValue: {
            authenticatedFetch: (input: RequestInfo | URL, init?: RequestInit) =>
              window.fetch(input, { ...init, credentials: 'include' }),
          },
        },
      ],
    }).compileComponents();
    const service = TestBed.inject(FileService);
    const file = new File(['%PDF-1.7\nmissing eof'], 'record.pdf', { type: 'application/pdf' });

    await expectAsync(service.upload(file)).toBeRejectedWithError(
      'The selected file does not have a complete PDF ending.',
    );
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('reports server integrity failures without a success-shaped result', async () => {
    window.fetch = jasmine.createSpy('fetch').and.resolveTo(new Response(
      JSON.stringify({ error: 'stored document failed integrity verification' }),
      { status: 502, headers: { 'Content-Type': 'application/json' } },
    )) as typeof fetch;
    await TestBed.configureTestingModule({
      providers: [
        FileService,
        {
          provide: AuthService,
          useValue: {
            authenticatedFetch: (input: RequestInfo | URL, init?: RequestInit) =>
              window.fetch(input, { ...init, credentials: 'include' }),
          },
        },
      ],
    }).compileComponents();
    const service = TestBed.inject(FileService);

    await expectAsync(service.verifyIntegrity('document-id'))
      .toBeRejectedWithError('stored document failed integrity verification');
  });
});
