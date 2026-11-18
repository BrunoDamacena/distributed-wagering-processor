import {
  measureWager,
  WagerIngress,
  NO_WAGER_TELEMETRY,
  type WagerTelemetry,
} from './wager-telemetry.js';
import { applyWager } from './apply-wager.js';
import type { WagerStore } from './wager-store.js';
import {
  InboxOutcome,
  type InboxMessage,
} from '../../messaging/domain/inbox-message.js';
import { randomUUID } from 'node:crypto';
import { Money } from '../../shared/domain/money.js';
import { hashCanonicalPayload } from '../../shared/domain/canonical-payload.js';
import { WagerTransaction } from '../domain/wager-transaction.js';
import { submitWagerSchema } from './wager-command.js';
import {
  WagerApplicationError,
  WagerApplicationErrorCode as ErrorCode,
} from './wager-application-error.js';
import { wagerResult } from './wager-result.js';

/** No HTTP/ORM dependencies: both HTTP and SQS can invoke the same financial operation. */
export class ProcessWagerService {
  constructor(
    private readonly store: WagerStore,
    private readonly telemetry: WagerTelemetry = NO_WAGER_TELEMETRY,
  ) {}

  execute(
    rawCommand: unknown,
    context: {
      correlationId: string;
      delivery?: { consumerName: string; messageId: string };
    },
  ) {
    return measureWager(
      this.telemetry,
      context.delivery ? WagerIngress.Sqs : WagerIngress.Http,
      () => this.process(rawCommand, context),
    );
  }

  private async process(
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
        const result = await applyWager(session, tx, context.correlationId);
        await finalizeInbox(InboxOutcome.Accepted, tx.id);
        return result;
      },
    );
    // Raise conflicts only after committing their durable inbox outcome.
    if ('conflict' in outcome)
      throw new WagerApplicationError(ErrorCode.IdempotencyConflict);
    return outcome;
  }
}
