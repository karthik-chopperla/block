import { Component, OnInit, computed, inject, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { AuthService } from '../../services/auth.service';
import { ContractService, PendingSubmissionView } from '../../services/contract.service';
import { DocumentSummary, FileService } from '../../services/file.service';

@Component({
  selector: 'app-lawyer-home',
  standalone: true,
  imports: [RouterLink],
  templateUrl: './lawyer-home.component.html',
  styleUrl: './lawyer-home.component.scss',
})
export class LawyerHomeComponent implements OnInit {
  private contract = inject(ContractService);
  private auth = inject(AuthService);
  private fileService = inject(FileService);

  all = signal<PendingSubmissionView[]>([]);
  documents = signal<DocumentSummary[]>([]);
  busy = signal(true);
  error = signal<string | null>(null);
  documentsBusy = signal(true);
  documentsError = signal<string | null>(null);

  mine = computed(() => {
    const me = this.auth.address()?.toLowerCase();
    if (!me) return [];
    return this.all()
      .filter((s) => s.submittedBy.toLowerCase() === me)
      .reverse();
  });

  async ngOnInit(): Promise<void> {
    const [submissionResult, documentResult] = await Promise.allSettled([
      this.contract.getPendingSubmissions(),
      this.fileService.listDocuments(50, 0),
    ]);
    if (submissionResult.status === 'fulfilled') {
      this.all.set(submissionResult.value);
    } else {
      this.error.set(submissionResult.reason?.message ?? 'Failed to load submissions.');
    }
    if (documentResult.status === 'fulfilled') {
      this.documents.set(documentResult.value.documents);
    } else {
      this.documentsError.set(documentResult.reason?.message ?? 'Failed to load assigned documents.');
    }
    this.busy.set(false);
    this.documentsBusy.set(false);
  }

  formatDate(unix: number): string {
    return new Date(unix * 1000).toLocaleString();
  }

  async download(fileURL: string) {
    await this.fileService.downloadUrl(fileURL).catch((e: any) => {
      this.error.set(e?.message ?? 'Document download denied.');
    });
  }

  async reviewDocument(documentId: string): Promise<void> {
    try {
      await this.fileService.view(documentId);
    } catch (e: any) {
      this.documentsError.set(e?.message ?? 'Document preview is unavailable.');
    }
  }

  formatUploadDate(iso: string): string {
    return new Date(iso).toLocaleString();
  }
}
