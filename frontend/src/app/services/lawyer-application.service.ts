import { Injectable, inject } from '@angular/core';
import { AuthService } from './auth.service';
import { environment } from '../../environments/environment';

const BACKEND_URL = environment.backendUrl;

export type LawyerAppStatus = 'pending' | 'approved' | 'rejected';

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
    const res = await fetch(`${BACKEND_URL}/api/lawyer-applications`, {
      headers: { Authorization: `Bearer ${this.auth.getBackendToken()}` },
    });
    if (!res.ok) throw new Error(`Failed to load applications: ${res.status}`);
    return await res.json();
  }

  async listByWallet(address: string): Promise<LawyerApplication[]> {
    const res = await fetch(
      `${BACKEND_URL}/api/lawyer-applications/by-wallet/${address}`,
      { headers: { Authorization: `Bearer ${this.auth.getBackendToken()}` } },
    );
    if (!res.ok) throw new Error(`Failed to load applications: ${res.status}`);
    return await res.json();
  }

  async submit(input: SubmitLawyerApplicationInput): Promise<LawyerApplication> {
    const res = await fetch(`${BACKEND_URL}/api/lawyer-applications`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.auth.getBackendToken()}`,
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
    const res = await fetch(
      `${BACKEND_URL}/api/lawyer-applications/${id}/mark-approved`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${this.auth.getBackendToken()}` },
      },
    );
    if (!res.ok) throw new Error(`Failed to mark approved: ${res.status}`);
    return await res.json();
  }

  async markRejected(id: string, reason: string): Promise<LawyerApplication> {
    const res = await fetch(
      `${BACKEND_URL}/api/lawyer-applications/${id}/mark-rejected`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.auth.getBackendToken()}`,
        },
        body: JSON.stringify({ reason }),
      },
    );
    if (!res.ok) throw new Error(`Failed to mark rejected: ${res.status}`);
    return await res.json();
  }
}
