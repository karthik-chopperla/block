import { Component, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ContractService } from '../../services/contract.service';
import { PropertyService } from '../../services/property.service';

@Component({
  selector: 'app-transfer',
  standalone: true,
  imports: [FormsModule],
  templateUrl: './transfer.component.html',
  styleUrl: './transfer.component.scss',
})
export class TransferComponent {
  private contractService = inject(ContractService);
  private propertyService = inject(PropertyService);

  propertyId = '';
  newOwner = '';
  busy = signal(false);
  status = signal<{ kind: 'ok' | 'err'; msg: string } | null>(null);
  transactionHash = signal('');
  transactionStatus = signal<'pending' | 'confirmed' | 'failed' | 'unavailable' | ''>('');

  async submit() {
    if (!this.propertyId || !this.newOwner) {
      this.status.set({ kind: 'err', msg: 'Property ID and new owner address are required.' });
      return;
    }
    this.busy.set(true);
    this.status.set(null);
    let transactionHash: string | undefined;
    try {
      const txHash = await this.contractService.transferOwnership(
        this.propertyId,
        this.newOwner,
        (transactionHash) => {
          this.transactionHash.set(transactionHash);
          this.transactionStatus.set('pending');
          return this.propertyService.recordPendingTransaction(
            transactionHash,
            this.propertyId,
            'transfer',
          );
        },
        (transactionHash) => {
          this.transactionHash.set(transactionHash);
          this.transactionStatus.set('failed');
          return this.propertyService.markTransactionFailed(transactionHash);
        },
      );
      transactionHash = txHash;
      const reconciliation = await this.propertyService.reconcileTransaction(txHash, this.propertyId, 'transfer');
      if (reconciliation.status === 'pending') {
        this.transactionHash.set(txHash);
        this.transactionStatus.set('pending');
        this.status.set({ kind: 'ok', msg: `Ownership transfer submitted. Confirmation pending. Tx: ${txHash}` });
      } else if (reconciliation.status === 'confirmed') {
        this.transactionHash.set(txHash);
        this.transactionStatus.set('confirmed');
        this.status.set({ kind: 'ok', msg: `Ownership transferred and confirmed. Tx: ${txHash}` });
      } else if (reconciliation.status === 'unavailable') {
        this.transactionHash.set(txHash);
        this.transactionStatus.set('unavailable');
        this.status.set({ kind: 'err', msg: `Ownership transfer status unavailable. Use Refresh transaction. Tx: ${txHash}` });
      } else {
        throw new Error(`Ownership transfer is ${reconciliation.status}. Tx: ${txHash}`);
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
