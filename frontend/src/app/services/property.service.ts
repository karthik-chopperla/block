import { Injectable, inject } from '@angular/core';
import { environment } from '../../environments/environment';
import { AuthService } from './auth.service';

export interface PropertyRevision {
  docHash: string;
  recordedOwner: string;
  timestamp: number;
  note: string;
  submitter: string;
  fileURL: string;
}

export interface PropertyDetail {
  propertyId: string;
  currentOwner: string;
  history: PropertyRevision[];
}

export interface PropertySummary {
  propertyId: string;
  currentOwner: string;
  status: string;
  registeredAt: string;
  lastTransactionHash: string | null;
  lastBlockNumber: number | null;
  updatedAt: string;
}

export interface PropertyListResult {
  properties: PropertySummary[];
  total: number;
  limit: number;
  offset: number;
}

@Injectable({ providedIn: 'root' })
export class PropertyService {
  private auth = inject(AuthService);

  async listProperties(limit = 20, offset = 0, search?: string): Promise<PropertyListResult> {
    const query = new URLSearchParams({
      limit: String(limit),
      offset: String(offset),
      ...(search ? { search } : {}),
    });
    const response = await fetch(
      `${environment.backendUrl}/api/properties?${query}`,
    );
    if (!response.ok) {
      throw new Error(`Property list failed: ${response.status}`);
    }
    return await response.json() as PropertyListResult;
  }

  async getProperty(propertyId: string): Promise<PropertyDetail> {
    const response = await fetch(
      `${environment.backendUrl}/api/properties/${encodeURIComponent(propertyId)}`,
    );
    if (!response.ok) {
      if (response.status === 404) throw new Error('Property not found.');
      throw new Error(`Property lookup failed: ${response.status}`);
    }
    return await response.json() as PropertyDetail;
  }

  async reconcileTransaction(
    transactionHash: string,
    propertyId: string,
    operation: 'register' | 'amend' | 'transfer',
  ): Promise<{ status: 'pending' | 'confirmed' | 'failed' | 'unavailable'; transactionHash: string }> {
    const response = await this.auth.authenticatedFetch(
      `${environment.backendUrl}/api/properties/transactions/${encodeURIComponent(transactionHash)}/reconcile`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ propertyId, operation }),
      },
    );
    if (!response.ok) {
      throw new Error(`Property transaction reconciliation failed: ${response.status}`);
    }
    return await response.json() as { status: 'pending' | 'confirmed' | 'failed'; transactionHash: string };
  }

  async recordPendingTransaction(
    transactionHash: string,
    propertyId: string,
    operation: 'register' | 'amend' | 'transfer',
  ): Promise<void> {
    const response = await this.auth.authenticatedFetch(
      `${environment.backendUrl}/api/properties/transactions/${encodeURIComponent(transactionHash)}/pending`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ propertyId, operation }),
      },
    );
    if (!response.ok) {
      throw new Error(`Property transaction tracking failed: ${response.status}`);
    }
  }

  async markTransactionFailed(transactionHash: string): Promise<void> {
    const response = await this.auth.authenticatedFetch(
      `${environment.backendUrl}/api/properties/transactions/${encodeURIComponent(transactionHash)}/failed`,
      {
        method: 'POST',
      },
    );
    if (!response.ok && response.status !== 404) {
      throw new Error(`Property transaction failure tracking failed: ${response.status}`);
    }
  }

  async getTransaction(transactionHash: string): Promise<{
    transactionHash: string;
    propertyId: string;
    operation: string;
    status: 'pending' | 'confirmed' | 'failed' | 'unavailable';
    blockNumber: number | null;
  }> {
    const response = await this.auth.authenticatedFetch(
      `${environment.backendUrl}/api/properties/transactions/${encodeURIComponent(transactionHash)}`,
    );
    if (!response.ok) {
      throw new Error(`Property transaction status failed: ${response.status}`);
    }
    return await response.json();
  }
}
