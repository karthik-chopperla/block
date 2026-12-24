import { Injectable, inject } from '@angular/core';
import { AuthService } from './auth.service';
import { environment } from '../../environments/environment';

const BACKEND_URL = environment.backendUrl;

export interface UploadResult {
  filename: string;
  documentId: string;
  originalName: string;
  size: number;
  mimeType: string;
  hash: string;
  localIntegrity: 'verified';
  blockchainVerification: 'not_checked';
  category: DocumentCategory;
  lifecycleStatus: 'active';
  url: string;
}

export type DocumentCategory =
  | 'property_record'
  | 'identity'
  | 'survey'
  | 'legal_opinion'
  | 'other';

export type DocumentLifecycleStatus =
  | 'uploading'
  | 'active'
  | 'archived'
  | 'upload_failed'
  | 'missing'
  | 'integrity_failed';

export interface DocumentSummary {
  id: string;
  applicationId: string | null;
  propertyId: string | null;
  ownerWallet: string;
  uploaderWallet: string;
  contentHash: string;
  originalName: string;
  sizeBytes: number;
  mimeType: string;
  uploadedAt: string;
  category: DocumentCategory;
  lifecycleStatus: DocumentLifecycleStatus;
  integrityVerifiedAt: string | null;
  archivedAt: string | null;
}

export interface DocumentIntegrityResult {
  documentId: string;
  contentHash: string;
  byteIntegrity: 'verified';
  sizeBytes: number;
  verifiedAt: string;
  blockchainVerification: {
    status: 'not_applicable' | 'unavailable' | 'mismatch' | 'verified';
    exists: boolean | null;
    isCurrent: boolean | null;
    revisionIndex: number | null;
  };
}

export interface DocumentLifecycleEvent {
  actorWallet: string | null;
  action: string;
  previousStatus: string | null;
  newStatus: string | null;
  details: Record<string, unknown>;
  occurredAt: string;
}

export interface DocumentListFilters {
  search?: string;
  propertyId?: string;
  applicationId?: string;
  category?: DocumentCategory;
  status?: DocumentLifecycleStatus | 'all';
  uploaderWallet?: string;
}

export interface DocumentListResult {
  documents: DocumentSummary[];
  total: number;
  limit: number;
  offset: number;
}

export interface DocumentStorageReconciliation {
  pendingUploadsRecovered: number;
  missingObjects: number;
  integrityFailures: number;
  orphanObjectsQueued: number;
  objectsDeleted: number;
  cleanupRetries: number;
}

@Injectable({ providedIn: 'root' })
export class FileService {
  private auth = inject(AuthService);

  async listDocuments(
    limit = 20,
    offset = 0,
    filters: DocumentListFilters = {},
  ): Promise<DocumentListResult> {
    const query = new URLSearchParams({
      limit: String(limit),
      offset: String(offset),
      ...Object.fromEntries(
        Object.entries(filters).filter((entry): entry is [string, string] =>
          typeof entry[1] === 'string' && entry[1].length > 0),
      ),
    });
    const res = await this.auth.authenticatedFetch(`${BACKEND_URL}/api/documents?${query}`);
    if (!res.ok) {
      throw new Error(`Document list failed: ${res.status}`);
    }
    return await res.json() as DocumentListResult;
  }

  async upload(
    file: File,
    propertyId?: string,
    applicationId?: string,
    category: DocumentCategory = 'other',
  ): Promise<UploadResult> {
    if (file.type !== 'application/pdf') {
      throw new Error('Only PDF files are allowed.');
    }
    if (file.size === 0) {
      throw new Error('The selected PDF is empty.');
    }
    if (file.size > 25 * 1024 * 1024) {
      throw new Error('PDF must be 25 MB or smaller.');
    }
    const header = new Uint8Array(await file.slice(0, 5).arrayBuffer());
    if (new TextDecoder().decode(header) !== '%PDF-') {
      throw new Error('The selected file is not a PDF.');
    }
    const tailBytes = new Uint8Array(
      await file.slice(Math.max(0, file.size - 1024)).arrayBuffer(),
    );
    if (!/%%EOF\s*$/.test(new TextDecoder().decode(tailBytes))) {
      throw new Error('The selected file does not have a complete PDF ending.');
    }
    const fd = new FormData();
    fd.append('file', file);
    if (propertyId) fd.append('propertyId', propertyId);
    if (applicationId) fd.append('applicationId', applicationId);
    fd.append('category', category);
    const res = await this.auth.authenticatedFetch(`${BACKEND_URL}/api/files/upload`, {
      method: 'POST',
      body: fd,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`Upload failed: ${res.status} ${text}`);
    }
    return (await res.json()) as UploadResult;
  }

  async download(documentId: string): Promise<void> {
    const res = await this.auth.authenticatedFetch(
      `${BACKEND_URL}/api/documents/${encodeURIComponent(documentId)}`,
    );
    if (!res.ok) {
      throw new Error(`Document download failed: ${res.status}`);
    }
    const blob = await res.blob();
    const objectUrl = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = objectUrl;
    link.download = 'property-document.pdf';
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1_000);
  }

  async view(documentId: string): Promise<void> {
    const viewWindow = window.open('', '_blank');
    if (!viewWindow) {
      throw new Error('The PDF view window was blocked.');
    }
    const res = await this.auth.authenticatedFetch(
      `${BACKEND_URL}/api/documents/${encodeURIComponent(documentId)}?disposition=inline`,
    );
    if (!res.ok) {
      viewWindow.close();
      throw new Error(`Document download failed: ${res.status}`);
    }
    const blob = await res.blob();
    const objectUrl = URL.createObjectURL(blob);
    viewWindow.location.href = objectUrl;
    window.setTimeout(() => URL.revokeObjectURL(objectUrl), 60_000);
  }

  async downloadUrl(fileURL: string): Promise<void> {
    const match = /\/api\/documents\/([^/?#]+)$/.exec(fileURL);
    if (!match) throw new Error('This is a legacy public document reference and is no longer downloadable.');
    await this.download(match[1]);
  }

  async verifyIntegrity(documentId: string): Promise<DocumentIntegrityResult> {
    const res = await this.auth.authenticatedFetch(
      `${BACKEND_URL}/api/documents/${encodeURIComponent(documentId)}/integrity`,
    );
    if (!res.ok) {
      const body = await res.json().catch(() => ({ error: res.statusText }));
      throw new Error(body?.error ?? `Document integrity check failed: ${res.status}`);
    }
    return await res.json() as DocumentIntegrityResult;
  }

  async archive(documentId: string, reason = ''): Promise<void> {
    const res = await this.auth.authenticatedFetch(
      `${BACKEND_URL}/api/documents/${encodeURIComponent(documentId)}`,
      {
        method: 'DELETE',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ reason }),
      },
    );
    if (!res.ok) {
      const body = await res.json().catch(() => ({ error: res.statusText }));
      throw new Error(body?.error ?? `Document archive failed: ${res.status}`);
    }
  }

  async history(documentId: string): Promise<DocumentLifecycleEvent[]> {
    const res = await this.auth.authenticatedFetch(
      `${BACKEND_URL}/api/documents/${encodeURIComponent(documentId)}/history`,
    );
    if (!res.ok) {
      const body = await res.json().catch(() => ({ error: res.statusText }));
      throw new Error(body?.error ?? `Document history failed: ${res.status}`);
    }
    return await res.json() as DocumentLifecycleEvent[];
  }

  async reconcileStorage(): Promise<DocumentStorageReconciliation> {
    const res = await this.auth.authenticatedFetch(`${BACKEND_URL}/api/admin/documents/reconcile`, {
      method: 'POST',
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({ error: res.statusText }));
      throw new Error(body?.error ?? `Document reconciliation failed: ${res.status}`);
    }
    return await res.json();
  }
}
