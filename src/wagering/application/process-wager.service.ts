import {
  InboxOutcome,
  type InboxMessage,
} from '../../messaging/domain/inbox-message.js';
import { randomUUID } from 'node:crypto';
import { DomainError } from '../../shared/domain/domain-error.js';
import { TransactionFailureCode as Failure } from '../../shared/domain/transaction-failure-code.js';
import { Money } from '../../shared/domain/money.js';
import { hashCanonicalPayload } from '../../shared/domain/canonical-payload.js';
import type { IntegrationEvent } from '../../shared/events/integration-event.js';
import { WalletBalanceChanged } from '../../wallets/domain/events/wallet-balance-changed.js';
import { WagerTransaction } from '../domain/wager-transaction.js';
import { WagerTransactionStatus as Status } from '../domain/wager-types.js';
import { WagerTransactionProcessed } from '../domain/events/wager-transaction-processed.js';
import { WagerTransactionRejected } from '../domain/events/wager-transaction-rejected.js';
import { WagerTransactionPendingReference } from '../domain/events/wager-transaction-pending-reference.js';
import { submitWagerSchema } from './wager-command.js';
import type { WagerStore, ReferenceSchedule } from './wager-store.js';
import {
  WagerApplicationError,
  WagerApplicationErrorCode as ErrorCode,
} from './wager-application-error.js';
import { wagerResult } from './wager-result.js';

const REFERENCE_TTL_MS = 15 * 60 * 1000;
const INITIAL_REFERENCE_RETRY_MS = 1000;
const rejectionCodes = new Set<string>(
  Object.values(Failure).filter(
    (code) => code !== Failure.InfrastructureFailure,
  ),
);

/** No HTTP/ORM dependencies: both HTTP and SQS can invoke the same financial operation. */
export class ProcessWagerService {
  constructor(private readonly store: WagerStore) {}

  async execute(
    rawCommand: unknown,
    context: {
      correlationId: string;
      delivery?: { consumerName: string; messageId: string };
    },
  ) {
    const parsed = submitWagerSchema.safeParse(rawCommand);
    if (!parsed.success)
      throw new WagerApplicationError(ErrorCode.InvalidRequest);
    const { idempotencyKey, ...business } = parsed.data;
    const money = Money.from(business.money);
    const { referenceExternalTransactionId, ...requiredBusiness } = business;
    const payloadHash = hashCanonicalPayload({
      ...requiredBusiness,
      money: { ...money.toJSON() },
      ...(referenceExternalTransactionId
        ? { referenceExternalTransactionId }
        : {}),
    });
    const command = { ...business, idempotencyKey };
    const outcome = await this.store.withLockedWallet(
      command.walletId,
      async (session) => {
        let inbox: InboxMessage | undefined;
        if (context.delivery) {
          const deliveryHash = hashCanonicalPayload({
            payloadHash,
            idempotencyKey,
          });
          inbox = await session.receiveInbox({
            ...context.delivery,
            payloadHash: deliveryHash,
          });
          if (!inbox.matchesPayload(deliveryHash))
            throw new WagerApplicationError(ErrorCode.InboxPayloadConflict);
          if (inbox.outcome === InboxOutcome.Conflict)
            return { conflict: true } as const;
        }
        const finalizeInbox = async (
          outcome: InboxOutcome,
          transactionId?: string,
        ) => {
          if (inbox && !inbox.processedAt) {
            inbox.finalize(outcome, transactionId, session.now);
            await session.persistInbox(inbox);
          }
        };
        const replay = async (existing: WagerTransaction[]) => {
          if (
            existing.length !== 1 ||
            existing[0]!.idempotencyKey !== idempotencyKey ||
            !existing[0]!.matchesPayload(payloadHash) ||
            existing[0]!.providerId !== command.providerId ||
            existing[0]!.externalTransactionId !== command.externalTransactionId
          ) {
            await finalizeInbox(InboxOutcome.Conflict);
            return { conflict: true } as const;
          }
          await finalizeInbox(InboxOutcome.Replay, existing[0]!.id);
          return wagerResult(existing[0]!, true);
        };
        const existing = await session.findIdentity(command);
        if (existing.length) return replay(existing);
        const tx = WagerTransaction.create({
          ...command,
          id: randomUUID(),
          money,
          payloadHash,
          createdAt: session.now,
        });
        if (!(await session.reserve(tx, context.correlationId)))
          return replay(await session.findIdentity(command));
        let entry;
        let schedule: ReferenceSchedule | undefined;
        const reference = command.referenceExternalTransactionId
          ? await session.findReference(
              command.providerId,
              command.referenceExternalTransactionId,
            )
          : undefined;
        try {
          tx.assertWallet(session.wallet);
          // Validate reference context before consulting its reversal slot. Wallet.apply independently protects domain invariants.
          tx.ledgerDirectionFor(reference);
          if (
            tx.requiresReference() &&
            reference &&
            (await session.isReversed(reference.id, tx.kind))
          )
            throw new DomainError(Failure.ReferenceAlreadyReversed);
          entry = session.wallet.apply(tx, {
            ledgerEntryId: randomUUID(),
            at: session.now,
            reference,
          });
        } catch (error) {
          if (
            !(error instanceof DomainError) ||
            !rejectionCodes.has(error.code)
          )
            throw error;
          if (
            (error.code === Failure.ReferenceNotFound ||
              error.code === Failure.ReferenceNotProcessed) &&
            (!reference || !reference.isTerminal())
          ) {
            tx.markPendingReference();
            schedule = {
              attempts: 0,
              nextAttemptAt: new Date(
                session.now.getTime() + INITIAL_REFERENCE_RETRY_MS,
              ),
              expiresAt: new Date(session.now.getTime() + REFERENCE_TTL_MS),
            };
          } else {
            tx.reject(
              error.code as Failure,
              {
                balance: session.wallet.balance,
                walletVersion: session.wallet.version,
              },
              session.now,
            );
          }
        }
        const eventContext = () => ({
          eventId: randomUUID(),
          correlationId: context.correlationId,
          occurredAt: session.now,
        });
        const events: IntegrationEvent<object>[] = [];
        if (tx.status === Status.Processed)
          events.push(WagerTransactionProcessed.from(tx, eventContext()));
        else if (tx.status === Status.Rejected)
          events.push(WagerTransactionRejected.from(tx, eventContext()));
        else
          events.push(
            WagerTransactionPendingReference.from(tx, eventContext()),
          );
        if (entry)
          events.push(
            WalletBalanceChanged.from(session.wallet, entry, eventContext()),
          );
        await session.persistOutcome({
          transaction: tx,
          entry,
          events,
          schedule,
          correlationId: context.correlationId,
        });
        await finalizeInbox(InboxOutcome.Accepted, tx.id);
        return wagerResult(tx, false);
      },
    );
    // Raise conflicts only after committing their durable inbox outcome.
    if ('conflict' in outcome)
      throw new WagerApplicationError(ErrorCode.IdempotencyConflict);
    return outcome;
  }
}
