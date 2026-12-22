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
  url: string;
}

@Injectable({ providedIn: 'root' })
export class FileService {
  private auth = inject(AuthService);

  async upload(file: File, propertyId?: string, applicationId?: string): Promise<UploadResult> {
    if (file.type && file.type !== 'application/pdf') {
      throw new Error('Only PDF files are allowed.');
    }
    if (file.size > 25 * 1024 * 1024) {
      throw new Error('PDF must be 25 MB or smaller.');
    }
    const header = new Uint8Array(await file.slice(0, 5).arrayBuffer());
    if (new TextDecoder().decode(header) !== '%PDF-') {
      throw new Error('The selected file is not a PDF.');
    }
    const fd = new FormData();
    fd.append('file', file);
    if (propertyId) fd.append('propertyId', propertyId);
    if (applicationId) fd.append('applicationId', applicationId);
    const res = await fetch(`${BACKEND_URL}/api/files/upload`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.auth.getBackendToken()}` },
      body: fd,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`Upload failed: ${res.status} ${text}`);
    }
    return (await res.json()) as UploadResult;
  }

  async download(documentId: string): Promise<void> {
    const res = await fetch(`${BACKEND_URL}/api/documents/${encodeURIComponent(documentId)}`, {
      headers: { Authorization: `Bearer ${this.auth.getBackendToken()}` },
    });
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
    const res = await fetch(`${BACKEND_URL}/api/documents/${encodeURIComponent(documentId)}`, {
      headers: { Authorization: `Bearer ${this.auth.getBackendToken()}` },
    });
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
}
