import { TestBed } from '@angular/core/testing';
import { AuthService } from './auth.service';
import { LawyerWorkflowService } from './lawyer-workflow.service';

describe('LawyerWorkflowService', () => {
  let originalFetch: typeof fetch;
  let service: LawyerWorkflowService;

  beforeEach(async () => {
    originalFetch = window.fetch;
    await TestBed.configureTestingModule({
      providers: [
        LawyerWorkflowService,
        {
          provide: AuthService,
          useValue: {
            authenticatedFetch: (input: RequestInfo | URL, init?: RequestInit) =>
              window.fetch(input, { ...init, credentials: 'include' }),
          },
        },
      ],
    }).compileComponents();
    service = TestBed.inject(LawyerWorkflowService);
  });

  afterEach(() => {
    window.fetch = originalFetch;
  });

  it('submits review data with the authenticated session and returns persisted status', async () => {
    const fetchSpy = jasmine.createSpy('fetch').and.resolveTo(new Response(JSON.stringify({
      id: 'review-1',
      status: 'submitted',
      recommendation: 'request_changes',
    }), { status: 201, headers: { 'Content-Type': 'application/json' } }));
    window.fetch = fetchSpy as typeof fetch;

    const result = await service.submitReview({
      assignmentId: '14',
      documentId: 'document-uuid',
      recommendation: 'request_changes',
      content: 'Please verify the parcel-boundary evidence.',
    });

    expect(fetchSpy).toHaveBeenCalled();
    const [url, init] = fetchSpy.calls.mostRecent().args as [string, RequestInit];
    expect(url.endsWith('/api/lawyer/reviews')).toBeTrue();
    expect(new Headers(init.headers).get('Authorization')).toBeNull();
    expect(init.credentials).toBe('include');
    expect(JSON.parse(String(init.body))).toEqual({
      assignmentId: '14',
      documentId: 'document-uuid',
      recommendation: 'request_changes',
      content: 'Please verify the parcel-boundary evidence.',
    });
    expect(result.status).toBe('submitted');
  });

  it('surfaces backend authorization and duplicate errors instead of simulating success', async () => {
    window.fetch = jasmine.createSpy('fetch').and.resolveTo(new Response(
      JSON.stringify({ error: 'a review already exists for this assignment and document' }),
      { status: 409, headers: { 'Content-Type': 'application/json' } },
    )) as typeof fetch;

    await expectAsync(service.submitReview({
      assignmentId: '14',
      recommendation: 'approve',
      content: 'Review text.',
    })).toBeRejectedWithError('a review already exists for this assignment and document');
  });

  it('sends assignment changes and revocations to their authenticated admin endpoints', async () => {
    const fetchSpy = jasmine.createSpy('fetch').and.callFake(() => Promise.resolve(new Response(
      JSON.stringify({ revoked: true, assignmentId: '14' }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    )));
    window.fetch = fetchSpy as typeof fetch;
    await service.updateAssignment('14', {
      lawyerWallet: '0x0000000000000000000000000000000000000001',
      propertyId: 'parcel-42',
    });
    await service.revokeAssignment('14', 'Matter closed');

    expect(fetchSpy.calls.argsFor(0)[0]).toContain('/api/admin/assignments/14');
    expect(fetchSpy.calls.argsFor(0)[1]?.method).toBe('PUT');
    expect(fetchSpy.calls.argsFor(1)[0]).toContain('/api/admin/assignments/14/revoke');
    expect(fetchSpy.calls.argsFor(1)[1]?.method).toBe('POST');
  });
});
