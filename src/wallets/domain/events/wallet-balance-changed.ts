import { DomainErrorCode } from '../../../shared/domain/domain-error-code.js';
import {
  IntegrationEvent,
  type EventContext,
} from '../../../shared/events/integration-event.js';
import type { MoneyProps } from '../../../shared/domain/money.js';
import { DomainError } from '../../../shared/domain/domain-error.js';
import type { LedgerDirection } from '../../../wagering/domain/wager-types.js';
import type { WalletLedgerEntry } from '../wallet-ledger-entry.js';
import type { Wallet } from '../wallet.js';

interface BalanceChangedData {
  walletId: string;
  transactionId: string;
  direction: LedgerDirection;
  money: MoneyProps;
  balanceBefore: MoneyProps;
  balanceAfter: MoneyProps;
  walletVersion: number;
}
export class WalletBalanceChanged extends IntegrationEvent<BalanceChangedData> {
  readonly eventType = 'WalletBalanceChanged';
  readonly version = 1;
  private constructor(
    wallet: Wallet,
    entry: WalletLedgerEntry,
    context: EventContext,
  ) {
    if (
      entry.walletId !== wallet.id ||
      entry.walletVersion !== wallet.version ||
      !entry.balanceAfter.equals(wallet.balance)
    ) {
      throw new DomainError(DomainErrorCode.BalanceEventContextMismatch);
    }
    super({
      ...context,
      aggregateId: wallet.id,
      data: {
        walletId: wallet.id,
        transactionId: entry.transactionId,
        direction: entry.direction,
        money: entry.money.toJSON(),
        balanceBefore: entry.balanceBefore.toJSON(),
        balanceAfter: entry.balanceAfter.toJSON(),
        walletVersion: wallet.version,
      },
    });
    Object.freeze(this);
  }
  static from(wallet: Wallet, entry: WalletLedgerEntry, context: EventContext) {
    return new WalletBalanceChanged(wallet, entry, context);
  }
}
