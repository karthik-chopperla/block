import { Component, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { HashService } from '../../services/hash.service';
import { ContractService } from '../../services/contract.service';
import { FileService } from '../../services/file.service';
import { PropertyService } from '../../services/property.service';

@Component({
  selector: 'app-amend',
  standalone: true,
  imports: [FormsModule],
  templateUrl: './amend.component.html',
  styleUrl: './amend.component.scss',
})
export class AmendComponent {
  private hashService = inject(HashService);
  private contractService = inject(ContractService);
  private fileService = inject(FileService);
  private propertyService = inject(PropertyService);

  propertyId = '';
  note = '';
  selectedFile = signal<File | null>(null);
  fileName = signal<string | null>(null);
  hash = signal<string | null>(null);
  busy = signal(false);
  status = signal<{ kind: 'ok' | 'err'; msg: string } | null>(null);
  transactionHash = signal('');
  transactionStatus = signal<'pending' | 'confirmed' | 'failed' | 'unavailable' | ''>('');

  async onFileChange(ev: Event) {
    const input = ev.target as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) return;
    this.selectedFile.set(file);
    this.fileName.set(file.name);
    this.hash.set(null);
    this.busy.set(true);
    try {
      this.hash.set(await this.hashService.sha256OfFile(file));
    } finally {
      this.busy.set(false);
    }
  }

  async submit() {
    const file = this.selectedFile();
    if (!this.propertyId || !this.hash() || !file) {
      this.status.set({ kind: 'err', msg: 'Pick a file and enter the property ID.' });
      return;
    }
    this.busy.set(true);
    this.status.set(null);
    let transactionHash: string | undefined;
    try {
      const upload = await this.fileService.upload(file, this.propertyId);
      if (upload.hash.toLowerCase() !== this.hash()!.toLowerCase()) {
        throw new Error('Upload hash mismatch — backend stored a different file.');
      }
      const txHash = await this.contractService.amendProperty(
        this.propertyId,
        this.hash()!,
        this.note,
        upload.url,
        (transactionHash) => {
          this.transactionHash.set(transactionHash);
          this.transactionStatus.set('pending');
          return this.propertyService.recordPendingTransaction(
            transactionHash,
            this.propertyId,
            'amend',
          );
        },
        (transactionHash) => {
          this.transactionHash.set(transactionHash);
          this.transactionStatus.set('failed');
          return this.propertyService.markTransactionFailed(transactionHash);
        },
      );
      transactionHash = txHash;
      const reconciliation = await this.propertyService.reconcileTransaction(txHash, this.propertyId, 'amend');
      if (reconciliation.status === 'pending') {
        this.transactionHash.set(txHash);
        this.transactionStatus.set('pending');
        this.status.set({ kind: 'ok', msg: `Amendment submitted. Confirmation pending. Tx: ${txHash}` });
      } else if (reconciliation.status === 'confirmed') {
        this.transactionHash.set(txHash);
        this.transactionStatus.set('confirmed');
        this.status.set({ kind: 'ok', msg: `Amendment confirmed. Tx: ${txHash}` });
      } else if (reconciliation.status === 'unavailable') {
        this.transactionHash.set(txHash);
        this.transactionStatus.set('unavailable');
        this.status.set({ kind: 'err', msg: `Amendment status unavailable. Use Refresh transaction. Tx: ${txHash}` });
      } else {
        throw new Error(`Property amendment is ${reconciliation.status}. Tx: ${txHash}`);
      }
    } catch (e: any) {
      this.status.set({ kind: 'err', msg: e?.shortMessage ?? e?.message ?? 'Transaction failed' });
    } finally {
      this.busy.set(false);
    }
  }

  async refreshTransaction(): Promise<void> {
    const transactionHash = this.transactionHash();
    if (!transactionHash) return;
    try {
      const transaction = await this.propertyService.getTransaction(transactionHash);
      this.transactionStatus.set(transaction.status);
      this.status.set({
        kind: transaction.status === 'confirmed' ? 'ok' : 'err',
        msg: `Transaction ${transaction.status}. Tx: ${transactionHash}`,
      });
    } catch (error: unknown) {
      this.status.set({
        kind: 'err',
        msg: error instanceof Error ? error.message : 'Transaction status unavailable.',
      });
    }
  }
}
