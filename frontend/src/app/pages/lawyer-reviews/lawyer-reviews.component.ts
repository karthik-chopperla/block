import { Component, OnInit, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { DocumentSummary, FileService } from '../../services/file.service';
import {
  LawyerAssignment,
  LawyerReview,
  LawyerRecommendation,
  LawyerWorkflowService,
  ReviewDecision,
} from '../../services/lawyer-workflow.service';

@Component({
  selector: 'app-lawyer-reviews',
  standalone: true,
  imports: [FormsModule, RouterLink],
  templateUrl: './lawyer-reviews.component.html',
  styleUrl: './lawyer-reviews.component.scss',
})
export class LawyerReviewsComponent implements OnInit {
  private workflows = inject(LawyerWorkflowService);
  private files = inject(FileService);

  assignments = signal<LawyerAssignment[]>([]);
  reviews = signal<LawyerReview[]>([]);
  documents = signal<DocumentSummary[]>([]);
  busy = signal(true);
  submitting = signal(false);
  error = signal<string | null>(null);
  message = signal<string | null>(null);
  historyError = signal<string | null>(null);
  expandedReviewId = signal<string | null>(null);
  histories = signal<Record<string, ReviewDecision[]>>({});

  assignmentId = '';
  documentId = '';
  recommendation: LawyerRecommendation = 'information_only';
  content = '';

  selectedAssignment = computed(() =>
    this.assignments().find((assignment) => assignment.id === this.assignmentId) ?? null,
  );
  availableDocuments = computed(() => {
    const assignment = this.selectedAssignment();
    if (!assignment) return [];
    return this.documents().filter((document) =>
      assignment.applicationId
        ? document.applicationId === assignment.applicationId
        : document.propertyId === assignment.propertyId,
    );
  });

  async ngOnInit(): Promise<void> {
    await this.load();
  }

  async load(): Promise<void> {
    this.busy.set(true);
    this.error.set(null);
    const [assignments, reviews, documents] = await Promise.allSettled([
      this.workflows.lawyerAssignments(),
      this.workflows.lawyerReviews(),
      this.files.listDocuments(100, 0),
    ]);
    if (assignments.status === 'fulfilled') {
      this.assignments.set(assignments.value.assignments);
    } else {
      this.error.set(assignments.reason?.message ?? 'Could not load active assignments.');
    }
    if (reviews.status === 'fulfilled') this.reviews.set(reviews.value.reviews);
    else this.error.set(reviews.reason?.message ?? 'Could not load submitted reviews.');
    if (documents.status === 'fulfilled') this.documents.set(documents.value.documents);
    else this.error.set(documents.reason?.message ?? 'Could not load authorized documents.');
    if (this.assignmentId && !this.assignments().some((item) => item.id === this.assignmentId)) {
      this.assignmentId = '';
      this.documentId = '';
    }
    this.busy.set(false);
  }

  async submit(): Promise<void> {
    this.error.set(null);
    this.message.set(null);
    if (!this.assignmentId || !this.content.trim()) {
      this.error.set('Select an active assignment and enter review content.');
      return;
    }
    this.submitting.set(true);
    try {
      const review = await this.workflows.submitReview({
        assignmentId: this.assignmentId,
        ...(this.documentId ? { documentId: this.documentId } : {}),
        recommendation: this.recommendation,
        content: this.content.trim(),
      });
      this.message.set(`Review ${review.id} was submitted and is awaiting administrator review.`);
      this.content = '';
      this.documentId = '';
      await this.load();
    } catch (e: any) {
      this.error.set(e?.message ?? 'Review submission failed.');
    } finally {
      this.submitting.set(false);
    }
  }

  async toggleHistory(review: LawyerReview): Promise<void> {
    if (this.expandedReviewId() === review.id) {
      this.expandedReviewId.set(null);
      return;
    }
    this.expandedReviewId.set(review.id);
    if (Object.prototype.hasOwnProperty.call(this.histories(), review.id)) return;
    this.historyError.set(null);
    try {
      const history = await this.workflows.reviewHistory(review.id);
      this.histories.update((current) => ({ ...current, [review.id]: history }));
    } catch (e: any) {
      this.historyError.set(e?.message ?? 'Review history is unavailable.');
    }
  }

  async preview(documentId: string): Promise<void> {
    this.error.set(null);
    try {
      await this.files.view(documentId);
    } catch (e: any) {
      this.error.set(e?.message ?? 'Document preview is unavailable.');
    }
  }

  formatDate(date: string): string {
    return new Date(date).toLocaleString();
  }
}
