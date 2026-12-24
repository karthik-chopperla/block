import { Component, OnInit, inject, signal } from '@angular/core';
import { DocumentSummary, FileService, UploadResult } from '../../services/file.service';

@Component({
  selector: 'app-storage-test',
  standalone: true,
  templateUrl: './storage-test.component.html',
  styleUrl: './storage-test.component.scss',
})
export class StorageTestComponent implements OnInit {
  private fileService = inject(FileService);
  private readonly testDocumentIdsKey = 'propertyproof.storage-test.documentIds';

  selectedFile = signal<File | null>(null);
  busy = signal(false);
  status = signal('');
  documentId = signal('');
  contentHash = signal('');
  downloading = signal(false);
  viewing = signal(false);
  existingDocumentId = signal('');
  testDocumentIds = signal<string[]>([]);
  serverDocuments = signal<DocumentSummary[]>([]);
  libraryBusy = signal(false);
  libraryError = signal('');

  constructor() {
    this.testDocumentIds.set(this.readTestDocumentIds());
  }

  async ngOnInit(): Promise<void> {
    await this.loadDocumentLibrary();
  }

  async loadDocumentLibrary(): Promise<void> {
    this.libraryBusy.set(true);
    this.libraryError.set('');
    try {
      const result = await this.fileService.listDocuments();
      this.serverDocuments.set(result.documents);
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : '';
      if (/401|authentication|required/i.test(message)) {
        this.libraryError.set('Session expired or unauthorized. Sign in again.');
      } else if (/403|not authorized/i.test(message)) {
        this.libraryError.set('You are not authorized to view the document library.');
      } else if (/404/i.test(message)) {
        this.libraryError.set('Document library endpoint not found.');
      } else if (/503|unavailable/i.test(message)) {
        this.libraryError.set('Document library is temporarily unavailable.');
      } else {
        this.libraryError.set(message || 'Document library failed.');
      }
    } finally {
      this.libraryBusy.set(false);
    }
  }

  private readTestDocumentIds(): string[] {
    try {
      const value = JSON.parse(localStorage.getItem(this.testDocumentIdsKey) ?? '[]');
      return Array.isArray(value)
        ? value.filter((id): id is string => typeof id === 'string' && /^[-a-zA-Z0-9]+$/.test(id)).slice(-10)
        : [];
    } catch {
      return [];
    }
  }

  private persistTestDocumentId(documentId: string): void {
    const ids = [documentId, ...this.testDocumentIds().filter((id) => id !== documentId)].slice(0, 10);
    this.testDocumentIds.set(ids);
    try {
      localStorage.setItem(this.testDocumentIdsKey, JSON.stringify(ids));
    } catch {
      // The page remains usable if browser storage is unavailable.
    }
  }

  setExistingDocumentId(event: Event): void {
    this.existingDocumentId.set((event.target as HTMLInputElement).value.trim());
  }

  selectTestDocumentId(documentId: string): void {
    this.existingDocumentId.set(documentId);
  }

  private statusFromDownloadError(error: unknown): string {
    const message = error instanceof Error ? error.message : '';
    if (/(401|authentication|required)/i.test(message)) return 'Unauthorized: sign in again, then retry.';
    if (/403|not authorized/i.test(message)) return 'Not authorized to download this document.';
    if (/404|not found/i.test(message)) return 'Document not found.';
    if (/503|document storage unavailable|registry unavailable/i.test(message)) {
      return 'Server error: document storage or registry is unavailable.';
    }
    return message || 'Download failed.';
  }

  private statusFromUploadError(error: unknown): string {
    const message = error instanceof Error ? error.message : '';
    if (/401|authentication|required/i.test(message)) return 'Unauthorized: sign in again, then retry.';
    if (/413|25 MB/i.test(message)) return 'PDF exceeds the 25 MB upload limit.';
    if (/400|only PDF|PDF files|not a PDF/i.test(message)) return 'Invalid PDF upload.';
    if (/503|storage unavailable/i.test(message)) return 'Server error: document storage is unavailable.';
    return message || 'Upload failed.';
  }

  onFileSelected(event: Event): void {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0] ?? null;
    this.documentId.set('');
    this.contentHash.set('');
    if (!file) {
      this.selectedFile.set(null);
      this.status.set('');
      return;
    }
    if (file.type !== 'application/pdf' && !file.name.toLowerCase().endsWith('.pdf')) {
      this.selectedFile.set(null);
      this.status.set('Select a PDF file.');
      input.value = '';
      return;
    }
    this.selectedFile.set(file);
    this.status.set('PDF selected.');
  }

  async upload(): Promise<void> {
    const file = this.selectedFile();
    if (!file) {
      this.status.set('Select a PDF file first.');
      return;
    }
    this.busy.set(true);
    this.status.set('Uploading...');
    this.documentId.set('');
    this.contentHash.set('');
    try {
      const result: UploadResult = await this.fileService.upload(file);
      this.documentId.set(result.documentId);
      this.contentHash.set(result.hash);
      this.existingDocumentId.set(result.documentId);
      this.persistTestDocumentId(result.documentId);
      this.status.set('Upload succeeded.');
    } catch (error: unknown) {
      this.status.set(this.statusFromUploadError(error));
    } finally {
      this.busy.set(false);
    }
  }

  async download(): Promise<void> {
    const documentId = (this.existingDocumentId() || this.documentId()).trim();
    if (!documentId) {
      this.status.set('Enter a document ID.');
      return;
    }
    this.documentId.set(documentId);
    this.downloading.set(true);
    try {
      await this.fileService.download(documentId);
      this.status.set('Download succeeded.');
    } catch (error: unknown) {
      this.status.set(this.statusFromDownloadError(error));
    } finally {
      this.downloading.set(false);
    }
  }

  async downloadExisting(): Promise<void> {
    await this.download();
  }

  async view(): Promise<void> {
    const documentId = (this.existingDocumentId() || this.documentId()).trim();
    if (!documentId) {
      this.status.set('Enter a document ID.');
      return;
    }
    this.documentId.set(documentId);
    this.viewing.set(true);
    try {
      await this.fileService.view(documentId);
      this.status.set('PDF view opened.');
    } catch (error: unknown) {
      this.status.set(this.statusFromDownloadError(error));
    } finally {
      this.viewing.set(false);
    }
  }
}
