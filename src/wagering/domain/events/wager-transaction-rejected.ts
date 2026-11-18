import {
  IntegrationEvent,
  type EventContext,
} from '../../../shared/events/integration-event.js';
import { InvalidTransactionStateError } from '../../../shared/domain/domain-error.js';
import type { MoneyProps } from '../../../shared/domain/money.js';
import type { TransactionFailureCode } from '../../../shared/domain/transaction-failure-code.js';
import type { WagerTransaction } from '../wager-transaction.js';
import { WagerTransactionStatus as Status } from '../wager-types.js';

interface RejectedData {
  transactionId: string;
  walletId: string;
  status: Status.Rejected;
  failureCode: TransactionFailureCode;
  balance: MoneyProps;
  walletVersion: number;
}
export class WagerTransactionRejected extends IntegrationEvent<RejectedData> {
  readonly eventType = 'WagerTransactionRejected';
  readonly version = 1;
  private constructor(tx: WagerTransaction, context: EventContext) {
    if (tx.status !== Status.Rejected || !tx.result || !tx.failureCode)
      throw new InvalidTransactionStateError();
    super({
      ...context,
      aggregateId: tx.walletId,
      data: {
        transactionId: tx.id,
        walletId: tx.walletId,
        status: Status.Rejected,
        failureCode: tx.failureCode,
        balance: tx.result.balance.toJSON(),
        walletVersion: tx.result.walletVersion,
      },
    });
    Object.freeze(this);
  }
  static from(tx: WagerTransaction, context: EventContext) {
    return new WagerTransactionRejected(tx, context);
  }
}
