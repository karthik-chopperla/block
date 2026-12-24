import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { FileService } from '../../services/file.service';
import { LawyerWorkflowService } from '../../services/lawyer-workflow.service';
import { LawyerReviewsComponent } from './lawyer-reviews.component';

describe('LawyerReviewsComponent', () => {
  let fixture: ComponentFixture<LawyerReviewsComponent>;
  let workflows: jasmine.SpyObj<LawyerWorkflowService>;
  let files: jasmine.SpyObj<FileService>;

  beforeEach(async () => {
    workflows = jasmine.createSpyObj<LawyerWorkflowService>('LawyerWorkflowService', [
      'lawyerAssignments',
      'lawyerReviews',
      'submitReview',
      'reviewHistory',
    ]);
    files = jasmine.createSpyObj<FileService>('FileService', ['listDocuments', 'view']);
    workflows.lawyerAssignments.and.resolveTo({ assignments: [], total: 0 });
    workflows.lawyerReviews.and.resolveTo({ reviews: [], total: 0 });
    files.listDocuments.and.resolveTo({ documents: [], total: 0, limit: 100, offset: 0 });

    await TestBed.configureTestingModule({
      imports: [LawyerReviewsComponent],
      providers: [
        { provide: LawyerWorkflowService, useValue: workflows },
        { provide: FileService, useValue: files },
        provideRouter([]),
      ],
    }).compileComponents();
    fixture = TestBed.createComponent(LawyerReviewsComponent);
    fixture.detectChanges();
    await fixture.whenStable();
  });

  it('submits a persisted review and announces that it is awaiting admin review', async () => {
    workflows.submitReview.and.resolveTo({
      id: 'review-1',
      assignment_id: '14',
      application_id: 'application-1',
      property_id: null,
      document_id: null,
      recommendation: 'approve',
      content: 'Documents support the application.',
      status: 'submitted',
      submitted_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-01T00:00:00Z',
    });
    const component = fixture.componentInstance;
    component.assignmentId = '14';
    component.recommendation = 'approve';
    component.content = '  Documents support the application.  ';

    await component.submit();

    expect(workflows.submitReview).toHaveBeenCalledWith({
      assignmentId: '14',
      recommendation: 'approve',
      content: 'Documents support the application.',
    });
    expect(component.message()).toContain('awaiting administrator review');
    expect(component.error()).toBeNull();
  });

  it('does not show success when the review API rejects submission', async () => {
    workflows.submitReview.and.rejectWith(new Error('assignment no longer active'));
    const component = fixture.componentInstance;
    component.assignmentId = '14';
    component.content = 'Review text';

    await component.submit();

    expect(component.message()).toBeNull();
    expect(component.error()).toBe('assignment no longer active');
  });
});
