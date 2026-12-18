import { Injectable, inject } from '@angular/core';
import { AuthService } from './auth.service';

const BACKEND_URL = 'http://localhost:4500';

export interface UploadResult {
  filename: string;
  originalName: string;
  size: number;
  mimeType: string;
  hash: string;
  url: string;
}

@Injectable({ providedIn: 'root' })
export class FileService {
  private auth = inject(AuthService);

  async upload(file: File): Promise<UploadResult> {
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
}
