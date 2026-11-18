import {
  IntegrationEvent,
  type EventContext,
} from '../../../shared/events/integration-event.js';
import { InvalidTransactionStateError } from '../../../shared/domain/domain-error.js';
import type { WagerTransaction } from '../wager-transaction.js';
import { WagerTransactionStatus as Status } from '../wager-types.js';

interface PendingReferenceData {
  transactionId: string;
  walletId: string;
  status: Status.PendingReference;
  referenceExternalTransactionId: string;
}
export class WagerTransactionPendingReference extends IntegrationEvent<PendingReferenceData> {
  readonly eventType = 'WagerTransactionPendingReference';
  readonly version = 1;
  private constructor(tx: WagerTransaction, context: EventContext) {
    if (
      tx.status !== Status.PendingReference ||
      !tx.referenceExternalTransactionId
    )
      throw new InvalidTransactionStateError();
    super({
      ...context,
      aggregateId: tx.walletId,
      data: {
        transactionId: tx.id,
        walletId: tx.walletId,
        status: Status.PendingReference,
        referenceExternalTransactionId: tx.referenceExternalTransactionId,
      },
    });
    Object.freeze(this);
  }
  static from(tx: WagerTransaction, context: EventContext) {
    return new WagerTransactionPendingReference(tx, context);
  }
}
