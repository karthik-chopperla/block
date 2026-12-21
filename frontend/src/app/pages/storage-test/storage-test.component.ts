import { Component, inject, signal } from '@angular/core';
import { FileService, UploadResult } from '../../services/file.service';

@Component({
  selector: 'app-storage-test',
  standalone: true,
  templateUrl: './storage-test.component.html',
  styleUrl: './storage-test.component.scss',
})
export class StorageTestComponent {
  private fileService = inject(FileService);

  selectedFile = signal<File | null>(null);
  busy = signal(false);
  status = signal('');
  documentId = signal('');
  contentHash = signal('');
  downloading = signal(false);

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
      this.status.set('Upload succeeded.');
    } catch (error: unknown) {
      this.status.set(error instanceof Error ? error.message : 'Upload failed.');
    } finally {
      this.busy.set(false);
    }
  }

  async download(): Promise<void> {
    const documentId = this.documentId();
    if (!documentId) return;
    this.downloading.set(true);
    try {
      await this.fileService.download(documentId);
      this.status.set('Download succeeded.');
    } catch (error: unknown) {
      this.status.set(error instanceof Error ? error.message : 'Download failed.');
    } finally {
      this.downloading.set(false);
    }
  }
}
