import { Component, OnInit, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import {
  AdminAssignment,
  AssignmentEvent,
  AssignmentOptions,
  LawyerReview,
  LawyerWorkflowService,
  ReviewDecision,
} from '../../services/lawyer-workflow.service';

type AssignmentTarget = 'application' | 'property';
type DecisionStatus = 'accepted' | 'changes_requested' | 'rejected' | 'closed';

@Component({
  selector: 'app-admin-assignments',
  standalone: true,
  imports: [FormsModule],
  templateUrl: './admin-assignments.component.html',
  styleUrl: './admin-assignments.component.scss',
})
export class AdminAssignmentsComponent implements OnInit {
  private workflows = inject(LawyerWorkflowService);

  assignments = signal<AdminAssignment[]>([]);
  reviews = signal<LawyerReview[]>([]);
  options = signal<AssignmentOptions | null>(null);
  busy = signal(true);
  working = signal(false);
  error = signal<string | null>(null);
  message = signal<string | null>(null);
  history = signal<AssignmentEvent[]>([]);
  historyAssignmentId = signal<string | null>(null);
  decisionHistory = signal<ReviewDecision[]>([]);
  decisionReviewId = signal<string | null>(null);
  assignmentStatus = signal<'active' | 'revoked' | 'all'>('active');

  target: AssignmentTarget = 'application';
  lawyerWallet = '';
  targetId = '';
  revokeReason = '';
  reviewDecisionNote = '';
  editingId = signal<string | null>(null);
  editLawyerWallet = '';
  editTarget: AssignmentTarget = 'application';
  editTargetId = '';

  async ngOnInit(): Promise<void> {
    await this.load();
  }

  async load(): Promise<void> {
    this.busy.set(true);
    this.error.set(null);
    const [assignments, options, reviews] = await Promise.allSettled([
      this.workflows.adminAssignments(this.assignmentStatus()),
      this.workflows.assignmentOptions(),
      this.workflows.adminReviews(),
    ]);
    if (assignments.status === 'fulfilled') this.assignments.set(assignments.value.assignments);
    else this.error.set(assignments.reason?.message ?? 'Could not load assignments.');
    if (options.status === 'fulfilled') this.options.set(options.value);
    else this.error.set(options.reason?.message ?? 'Could not load assignment options.');
    if (reviews.status === 'fulfilled') this.reviews.set(reviews.value.reviews);
    else this.error.set(reviews.reason?.message ?? 'Could not load lawyer reviews.');
    this.busy.set(false);
  }

  async create(): Promise<void> {
    this.error.set(null);
    this.message.set(null);
    if (!this.lawyerWallet || !this.targetId.trim()) {
      this.error.set('Select a lawyer and provide an application or property identifier.');
      return;
    }
    this.working.set(true);
    try {
      await this.workflows.createAssignment({
        lawyerWallet: this.lawyerWallet,
        ...(this.target === 'application'
          ? { applicationId: this.targetId.trim() }
          : { propertyId: this.targetId.trim() }),
      });
      this.message.set('Assignment created.');
      this.targetId = '';
      await this.load();
    } catch (e: any) {
      this.error.set(e?.message ?? 'Assignment creation failed.');
    } finally {
      this.working.set(false);
    }
  }

  beginEdit(assignment: AdminAssignment): void {
    this.editingId.set(assignment.id);
    this.editLawyerWallet = assignment.lawyerWallet;
    this.editTarget = assignment.applicationId ? 'application' : 'property';
    this.editTargetId = assignment.applicationId ?? assignment.propertyId ?? '';
    this.error.set(null);
  }

  async saveEdit(assignment: AdminAssignment): Promise<void> {
    if (!this.editLawyerWallet || !this.editTargetId.trim()) {
      this.error.set('Select a lawyer and provide an assignment target.');
      return;
    }
    this.working.set(true);
    this.error.set(null);
    this.message.set(null);
    try {
      await this.workflows.updateAssignment(assignment.id, {
        lawyerWallet: this.editLawyerWallet,
        ...(this.editTarget === 'application'
          ? { applicationId: this.editTargetId.trim() }
          : { propertyId: this.editTargetId.trim() }),
      });
      this.editingId.set(null);
      this.message.set('Assignment updated.');
      await this.load();
    } catch (e: any) {
      this.error.set(e?.message ?? 'Assignment update failed.');
    } finally {
      this.working.set(false);
    }
  }

  async revoke(assignment: AdminAssignment): Promise<void> {
    if (!window.confirm('Revoke this lawyer assignment?')) return;
    this.working.set(true);
    this.error.set(null);
    this.message.set(null);
    try {
      await this.workflows.revokeAssignment(assignment.id, this.revokeReason);
      this.message.set('Assignment revoked.');
      await this.load();
    } catch (e: any) {
      this.error.set(e?.message ?? 'Assignment revocation failed.');
    } finally {
      this.working.set(false);
    }
  }

  async showAssignmentHistory(assignment: AdminAssignment): Promise<void> {
    this.historyAssignmentId.set(assignment.id);
    this.history.set([]);
    this.error.set(null);
    try {
      this.history.set(await this.workflows.assignmentHistory(assignment.id));
    } catch (e: any) {
      this.error.set(e?.message ?? 'Assignment history is unavailable.');
    }
  }

  async decide(review: LawyerReview, status: DecisionStatus): Promise<void> {
    this.working.set(true);
    this.error.set(null);
    this.message.set(null);
    try {
      await this.workflows.decideReview(review.id, status, this.reviewDecisionNote);
      this.reviewDecisionNote = '';
      this.message.set(`Review marked ${status.replace('_', ' ')}.`);
      await this.load();
    } catch (e: any) {
      this.error.set(e?.message ?? 'Review decision failed.');
    } finally {
      this.working.set(false);
    }
  }

  async showReviewHistory(review: LawyerReview): Promise<void> {
    this.decisionReviewId.set(review.id);
    this.decisionHistory.set([]);
    this.error.set(null);
    try {
      this.decisionHistory.set(await this.workflows.reviewHistory(review.id));
    } catch (e: any) {
      this.error.set(e?.message ?? 'Review decision history is unavailable.');
    }
  }

  formatDate(date: string): string {
    return new Date(date).toLocaleString();
  }

  async setAssignmentStatus(status: 'active' | 'revoked' | 'all'): Promise<void> {
    this.assignmentStatus.set(status);
    await this.load();
  }
}
