import { Injectable, inject } from '@angular/core';
import { AuthService } from './auth.service';
import { environment } from '../../environments/environment';

const BACKEND_URL = environment.backendUrl;

export type LawyerAppStatus = 'pending' | 'approved' | 'rejected' | 'revoked';

export interface LawyerApplication {
  id: string;
  fullName: string;
  email: string;
  walletAddress: string;
  barLicenseNumber: string;
  jurisdiction: string;
  reason: string;
  status: LawyerAppStatus;
  rejectReason?: string;
  submittedAt: string;
  resolvedAt?: string;
}

export interface LawyerApplicationDecision {
  actorWallet: string;
  previousStatus: LawyerAppStatus;
  newStatus: Exclude<LawyerAppStatus, 'pending'>;
  reason?: string;
  occurredAt: string;
}

export interface SubmitLawyerApplicationInput {
  fullName: string;
  email: string;
  walletAddress: string;
  barLicenseNumber: string;
  jurisdiction: string;
  reason: string;
}

@Injectable({ providedIn: 'root' })
export class LawyerApplicationService {
  private auth = inject(AuthService);

  async list(): Promise<LawyerApplication[]> {
    const res = await this.auth.authenticatedFetch(`${BACKEND_URL}/api/lawyer-applications`);
    if (!res.ok) throw new Error(`Failed to load applications: ${res.status}`);
    return await res.json();
  }

  async listByWallet(address: string): Promise<LawyerApplication[]> {
    const res = await this.auth.authenticatedFetch(
      `${BACKEND_URL}/api/lawyer-applications/by-wallet/${address}`,
    );
    if (!res.ok) throw new Error(`Failed to load applications: ${res.status}`);
    return await res.json();
  }

  async history(id: string): Promise<LawyerApplicationDecision[]> {
    const res = await this.auth.authenticatedFetch(
      `${BACKEND_URL}/api/lawyer-applications/${encodeURIComponent(id)}/history`,
    );
    if (!res.ok) throw new Error(`Failed to load application history: ${res.status}`);
    return await res.json() as LawyerApplicationDecision[];
  }

  async submit(input: SubmitLawyerApplicationInput): Promise<LawyerApplication> {
    const res = await this.auth.authenticatedFetch(`${BACKEND_URL}/api/lawyer-applications`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(input),
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({ error: res.statusText }));
      throw new Error(body?.error ?? `Submission failed (${res.status})`);
    }
    return await res.json();
  }

  async markApproved(id: string): Promise<LawyerApplication> {
    const res = await this.auth.authenticatedFetch(
      `${BACKEND_URL}/api/lawyer-applications/${id}/mark-approved`,
      {
        method: 'POST',
      },
    );
    if (!res.ok) throw new Error(`Failed to mark approved: ${res.status}`);
    return await res.json();
  }

  async markRejected(id: string, reason: string): Promise<LawyerApplication> {
    const res = await this.auth.authenticatedFetch(
      `${BACKEND_URL}/api/lawyer-applications/${id}/mark-rejected`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason }),
      },
    );
    if (!res.ok) throw new Error(`Failed to mark rejected: ${res.status}`);
    return await res.json();
  }

  async markRevoked(id: string): Promise<LawyerApplication> {
    const res = await this.auth.authenticatedFetch(
      `${BACKEND_URL}/api/lawyer-applications/${encodeURIComponent(id)}/mark-revoked`,
      {
        method: 'POST',
      },
    );
    if (!res.ok) {
      const body = await res.json().catch(() => ({ error: res.statusText }));
      throw new Error(body?.error ?? `Failed to record role revocation: ${res.status}`);
    }
    return await res.json() as LawyerApplication;
  }
}
