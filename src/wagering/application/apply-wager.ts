import { randomUUID } from 'node:crypto';
import { DomainError } from '../../shared/domain/domain-error.js';
import { TransactionFailureCode } from '../../shared/domain/transaction-failure-code.js';
import type { IntegrationEvent } from '../../shared/events/integration-event.js';
import { WalletBalanceChanged } from '../../wallets/domain/events/wallet-balance-changed.js';
import { WagerTransactionStatus } from '../domain/wager-types.js';
import type { WagerTransaction } from '../domain/wager-transaction.js';
import { WagerTransactionProcessed } from '../domain/events/wager-transaction-processed.js';
import { WagerTransactionRejected } from '../domain/events/wager-transaction-rejected.js';
import { WagerTransactionPendingReference } from '../domain/events/wager-transaction-pending-reference.js';
import type { WagerSession, ReferenceSchedule } from './wager-store.js';
import {
  initialReferenceSchedule,
  advanceReferenceSchedule,
} from './reference-retry-policy.js';
import { wagerResult } from './wager-result.js';

const rejectionCodes = new Set<string>(
  Object.values(TransactionFailureCode).filter(
    (code) => code !== TransactionFailureCode.InfrastructureFailure,
  ),
);

/** Shared financial rules for a new operation or a locked, due pending operation. */
export async function applyWager(
  session: WagerSession,
  tx: WagerTransaction,
  correlationId: string,
  retry?: ReferenceSchedule,
) {
  let entry;
  let schedule = retry
    ? advanceReferenceSchedule(retry, session.now)
    : undefined;
  const reject = (code: TransactionFailureCode) =>
    tx.reject(
      code,
      {
        balance: session.wallet.balance,
        walletVersion: session.wallet.version,
      },
      session.now,
    );
  if (retry && session.now >= retry.expiresAt)
    reject(TransactionFailureCode.ReferenceExpired);
  else {
    const reference = tx.referenceExternalTransactionId
      ? await session.findReference(
          tx.providerId,
          tx.referenceExternalTransactionId,
        )
      : undefined;
    try {
      tx.assertWallet(session.wallet);
      tx.ledgerDirectionFor(reference);
      if (
        tx.requiresReference() &&
        reference &&
        (await session.isReversed(reference.id, tx.kind))
      )
        throw new DomainError(TransactionFailureCode.ReferenceAlreadyReversed);
      entry = session.wallet.apply(tx, {
        ledgerEntryId: randomUUID(),
        at: session.now,
        reference,
      });
    } catch (error) {
      if (!(error instanceof DomainError) || !rejectionCodes.has(error.code))
        throw error;
      if (
        (error.code === TransactionFailureCode.ReferenceNotFound ||
          error.code === TransactionFailureCode.ReferenceNotProcessed) &&
        (!reference || !reference.isTerminal())
      ) {
        tx.markPendingReference();
        schedule ??= initialReferenceSchedule(session.now);
      } else reject(error.code as TransactionFailureCode);
    }
  }
  const eventContext = () => ({
    eventId: randomUUID(),
    correlationId,
    occurredAt: session.now,
  });
  const events: IntegrationEvent<object>[] = [];
  if (tx.status === WagerTransactionStatus.Processed)
    events.push(WagerTransactionProcessed.from(tx, eventContext()));
  else if (tx.status === WagerTransactionStatus.Rejected)
    events.push(WagerTransactionRejected.from(tx, eventContext()));
  else if (!retry)
    events.push(WagerTransactionPendingReference.from(tx, eventContext()));
  if (entry)
    events.push(
      WalletBalanceChanged.from(session.wallet, entry, eventContext()),
    );
  if (schedule && tx.isTerminal())
    schedule = { ...schedule, nextAttemptAt: null };
  await session.persistOutcome({
    transaction: tx,
    entry,
    events,
    schedule,
    correlationId,
  });
  return wagerResult(tx, false);
}
