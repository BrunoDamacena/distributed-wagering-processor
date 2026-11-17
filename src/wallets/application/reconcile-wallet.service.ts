import type { ReconciliationReader } from './reconciliation-reader.js';
import { WalletReadError, WalletReadErrorCode } from './wallet-read-error.js';

export class ReconcileWalletService {
  constructor(private readonly reader: ReconciliationReader) {}

  async execute(walletId: string) {
    const snapshot = await this.reader.read(walletId);
    if (!snapshot) throw new WalletReadError(WalletReadErrorCode.NotFound);
    const checkedEntries = Number(snapshot.checkedEntries);
    if (!Number.isSafeInteger(checkedEntries) || checkedEntries < 0)
      throw new WalletReadError(WalletReadErrorCode.PersistenceFailure);
    const money = (amount: string) => ({ amount, currency: snapshot.currency });
    return {
      walletId: snapshot.walletId,
      walletVersion: snapshot.walletVersion,
      storedBalance: money(snapshot.storedBalance),
      calculatedBalance: money(snapshot.calculatedBalance),
      // stored balance minus the independently reconstructed ledger balance.
      difference: money(snapshot.difference),
      checkedEntries,
      consistent: snapshot.consistent,
      checkedAt: snapshot.checkedAt.toISOString(),
    };
  }
}
