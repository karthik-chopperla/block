import { Component, OnInit, inject, signal } from '@angular/core';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { RevisionView } from '../../services/contract.service';
import { FileService } from '../../services/file.service';
import { PropertyService } from '../../services/property.service';

@Component({
  selector: 'app-property-detail',
  standalone: true,
  imports: [RouterLink],
  templateUrl: './property-detail.component.html',
  styleUrl: './property-detail.component.scss',
})
export class PropertyDetailComponent implements OnInit {
  private route = inject(ActivatedRoute);
  private fileService = inject(FileService);
  private propertyService = inject(PropertyService);

  propertyId = signal<string>('');
  history = signal<RevisionView[]>([]);
  currentOwner = signal<string | null>(null);
  busy = signal(true);
  error = signal<string | null>(null);

  async ngOnInit(): Promise<void> {
    const id = this.route.snapshot.paramMap.get('id') ?? '';
    this.propertyId.set(id);
    if (!id) {
      this.busy.set(false);
      this.error.set('No property ID supplied.');
      return;
    }

    try {
      const property = await this.propertyService.getProperty(id);
      this.history.set(property.history.map((revision) => ({
        docHash: revision.docHash,
        recordedOwner: revision.recordedOwner,
        timestamp: revision.timestamp,
        note: revision.note,
        submitter: revision.submitter,
        fileURL: revision.fileURL,
      })));
      this.currentOwner.set(property.currentOwner);
      if (property.history.length === 0) {
        this.error.set('No record found for that property ID.');
      }
    } catch (e: any) {
      this.error.set(e?.shortMessage ?? e?.message ?? 'Failed to load property.');
    } finally {
      this.busy.set(false);
    }
  }

  formatDate(unix: number): string {
    return new Date(unix * 1000).toLocaleString();
  }

  isZeroAddress(addr: string | null): boolean {
    return !addr || addr === '0x0000000000000000000000000000000000000000';
  }

  async download(fileURL: string) {
    await this.fileService.downloadUrl(fileURL).catch((e: any) => {
      this.error.set(e?.message ?? 'Document download denied.');
    });
  }
}
