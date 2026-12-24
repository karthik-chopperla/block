import { Injectable, inject } from '@angular/core';
import { AuthService } from './auth.service';
import { environment } from '../../environments/environment';

const BACKEND_URL = environment.backendUrl;

export type LawyerRecommendation = 'approve' | 'reject' | 'request_changes' | 'information_only';
export type LawyerReviewStatus =
  | 'submitted'
  | 'accepted'
  | 'changes_requested'
  | 'rejected'
  | 'closed';

export interface LawyerAssignment {
  id: string;
  applicationId: string | null;
  propertyId: string | null;
  grantedAt: string;
  updatedAt: string;
}

export interface LawyerReview {
  id: string;
  assignment_id: string;
  lawyer_wallet?: string;
  application_id: string | null;
  property_id: string | null;
  document_id: string | null;
  recommendation: LawyerRecommendation;
  content: string;
  status: LawyerReviewStatus;
  submitted_at: string;
  updated_at: string;
}

export interface AdminAssignment extends LawyerAssignment {
  lawyerWallet: string;
  grantedBy: string;
  updatedBy: string | null;
  revokedAt: string | null;
}

export interface AssignmentOptions {
  lawyers: Array<{ walletAddress: string; fullName: string; jurisdiction: string }>;
  pendingApplications: Array<{
    id: string;
    fullName: string;
    email: string;
    walletAddress: string;
    submittedAt: string;
  }>;
  properties: Array<{ propertyId: string; currentOwner: string | null }>;
}

export interface AssignmentEvent {
  actorWallet: string;
  action: 'created' | 'updated' | 'revoked';
  previousLawyerWallet: string | null;
  newLawyerWallet: string | null;
  previousApplicationId: string | null;
  newApplicationId: string | null;
  previousPropertyId: string | null;
  newPropertyId: string | null;
  reason: string | null;
  occurredAt: string;
}

export interface ReviewDecision {
  actorWallet: string;
  previousStatus: LawyerReviewStatus;
  newStatus: LawyerReviewStatus;
  note: string;
  occurredAt: string;
}

@Injectable({ providedIn: 'root' })
export class LawyerWorkflowService {
  private auth = inject(AuthService);

  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const headers = new Headers(init.headers);
    if (init.body) headers.set('Content-Type', 'application/json');
    const response = await this.auth.authenticatedFetch(`${BACKEND_URL}${path}`, {
      ...init,
      headers,
    });
    if (!response.ok) {
      const body = await response.json().catch(() => ({ error: response.statusText }));
      throw new Error(body?.error ?? `Request failed (${response.status})`);
    }
    return await response.json() as T;
  }

  async lawyerAssignments(): Promise<{ assignments: LawyerAssignment[]; total: number }> {
    return await this.request('/api/lawyer/assignments');
  }

  async lawyerReviews(): Promise<{ reviews: LawyerReview[]; total: number }> {
    return await this.request('/api/lawyer/reviews');
  }

  async submitReview(input: {
    assignmentId: string;
    documentId?: string;
    recommendation: LawyerRecommendation;
    content: string;
  }): Promise<LawyerReview> {
    return await this.request('/api/lawyer/reviews', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }

  async reviewHistory(reviewId: string): Promise<ReviewDecision[]> {
    return await this.request(`/api/lawyer/reviews/${encodeURIComponent(reviewId)}/history`);
  }

  async adminAssignments(status: 'active' | 'revoked' | 'all' = 'active'): Promise<{
    assignments: AdminAssignment[];
    total: number;
    limit: number;
    offset: number;
  }> {
    return await this.request(`/api/admin/assignments?status=${status}&limit=100&offset=0`);
  }

  async assignmentOptions(): Promise<AssignmentOptions> {
    return await this.request('/api/admin/assignment-options?limit=100&offset=0');
  }

  async createAssignment(input: {
    lawyerWallet: string;
    applicationId?: string;
    propertyId?: string;
  }): Promise<AdminAssignment> {
    return await this.request('/api/admin/assignments', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }

  async updateAssignment(
    assignmentId: string,
    input: { lawyerWallet: string; applicationId?: string; propertyId?: string },
  ): Promise<AdminAssignment> {
    return await this.request(`/api/admin/assignments/${encodeURIComponent(assignmentId)}`, {
      method: 'PUT',
      body: JSON.stringify(input),
    });
  }

  async revokeAssignment(assignmentId: string, reason: string): Promise<void> {
    await this.request(`/api/admin/assignments/${encodeURIComponent(assignmentId)}/revoke`, {
      method: 'POST',
      body: JSON.stringify({ reason }),
    });
  }

  async assignmentHistory(assignmentId: string): Promise<AssignmentEvent[]> {
    return await this.request(
      `/api/admin/assignments/${encodeURIComponent(assignmentId)}/history`,
    );
  }

  async adminReviews(status = ''): Promise<{ reviews: LawyerReview[]; total: number }> {
    const query = status ? `?status=${encodeURIComponent(status)}` : '';
    return await this.request(`/api/admin/reviews${query}`);
  }

  async decideReview(
    reviewId: string,
    status: 'accepted' | 'changes_requested' | 'rejected' | 'closed',
    note: string,
  ): Promise<{ id: string; status: LawyerReviewStatus; updated_at: string }> {
    return await this.request(`/api/admin/reviews/${encodeURIComponent(reviewId)}/decision`, {
      method: 'POST',
      body: JSON.stringify({ status, note }),
    });
  }
}
