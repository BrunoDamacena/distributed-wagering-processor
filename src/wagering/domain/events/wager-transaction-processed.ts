import { DomainErrorCode } from '../../../shared/domain/domain-error-code.js';
import {
  IntegrationEvent,
  type EventContext,
} from '../../../shared/events/integration-event.js';
import type { MoneyProps } from '../../../shared/domain/money.js';
import { DomainError } from '../../../shared/domain/domain-error.js';
import type { WagerTransaction } from '../wager-transaction.js';
import {
  type WagerTransactionKind,
  WagerTransactionStatus,
} from '../wager-types.js';

interface ProcessedData {
  transactionId: string;
  walletId: string;
  kind: WagerTransactionKind;
  status: WagerTransactionStatus.Processed;
  balance: MoneyProps;
  walletVersion: number;
}
export class WagerTransactionProcessed extends IntegrationEvent<ProcessedData> {
  readonly eventType = 'WagerTransactionProcessed';
  readonly version = 1;
  private constructor(tx: WagerTransaction, context: EventContext) {
    if (tx.status !== WagerTransactionStatus.Processed || !tx.result)
      throw new DomainError(DomainErrorCode.TransactionNotProcessed);
    super({
      ...context,
      aggregateId: tx.walletId,
      data: {
        transactionId: tx.id,
        walletId: tx.walletId,
        kind: tx.kind,
        status: WagerTransactionStatus.Processed,
        balance: tx.result.balance.toJSON(),
        walletVersion: tx.result.walletVersion,
      },
    });
    Object.freeze(this);
  }
  static from(tx: WagerTransaction, context: EventContext) {
    return new WagerTransactionProcessed(tx, context);
  }
}
