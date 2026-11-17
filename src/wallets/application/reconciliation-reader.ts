/** A single committed database snapshot; amounts/counts never pass through JS numbers. */
export interface ReconciliationSnapshot {
  walletId: string;
  currency: string;
  walletVersion: number;
  storedBalance: string;
  calculatedBalance: string;
  difference: string;
  checkedEntries: string;
  consistent: boolean;
  checkedAt: Date;
}
export const RECONCILIATION_READER = Symbol('RECONCILIATION_READER');
export interface ReconciliationReader {
  read(walletId: string): Promise<ReconciliationSnapshot | undefined>;
}
