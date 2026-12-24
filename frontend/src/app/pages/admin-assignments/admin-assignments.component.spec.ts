import { ComponentFixture, TestBed } from '@angular/core/testing';
import { LawyerWorkflowService } from '../../services/lawyer-workflow.service';
import { AdminAssignmentsComponent } from './admin-assignments.component';

describe('AdminAssignmentsComponent', () => {
  let fixture: ComponentFixture<AdminAssignmentsComponent>;
  let workflows: jasmine.SpyObj<LawyerWorkflowService>;

  beforeEach(async () => {
    workflows = jasmine.createSpyObj<LawyerWorkflowService>('LawyerWorkflowService', [
      'adminAssignments',
      'assignmentOptions',
      'adminReviews',
      'createAssignment',
      'decideReview',
      'reviewHistory',
    ]);
    workflows.adminAssignments.and.resolveTo({
      assignments: [],
      total: 0,
      limit: 100,
      offset: 0,
    });
    workflows.assignmentOptions.and.resolveTo({
      lawyers: [],
      pendingApplications: [],
      properties: [],
    });
    workflows.adminReviews.and.resolveTo({ reviews: [], total: 0 });

    await TestBed.configureTestingModule({
      imports: [AdminAssignmentsComponent],
      providers: [{ provide: LawyerWorkflowService, useValue: workflows }],
    }).compileComponents();
    fixture = TestBed.createComponent(AdminAssignmentsComponent);
    fixture.detectChanges();
    await fixture.whenStable();
  });

  it('creates an assignment through the API and shows persisted-workflow feedback', async () => {
    const component = fixture.componentInstance;
    component.lawyerWallet = '0x0000000000000000000000000000000000000001';
    component.targetId = 'application-1';

    await component.create();

    expect(workflows.createAssignment).toHaveBeenCalledWith({
      lawyerWallet: component.lawyerWallet,
      applicationId: 'application-1',
    });
    expect(component.message()).toBe('Assignment created.');
    expect(component.error()).toBeNull();
  });

  it('shows administrator decision failures without reporting a successful decision', async () => {
    workflows.decideReview.and.rejectWith(new Error('review was already decided'));
    const component = fixture.componentInstance;
    const review = {
      id: 'review-1',
      assignment_id: '14',
      application_id: 'application-1',
      property_id: null,
      document_id: null,
      recommendation: 'approve' as const,
      content: 'Review text.',
      status: 'submitted' as const,
      submitted_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-01T00:00:00Z',
    };

    await component.decide(review, 'accepted');

    expect(component.message()).toBeNull();
    expect(component.error()).toBe('review was already decided');
  });
});
