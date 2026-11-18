import type {
  ReferenceRetryStore,
  PendingReferenceWork,
} from '../application/reference-retry-store.js';
import { InboxMessage } from '../../messaging/domain/inbox-message.js';
import { Injectable } from '@nestjs/common';
import { LockMode, raw } from '@mikro-orm/core';
import { MikroORM, type EntityManager } from '@mikro-orm/postgresql';
import type { FilterQuery } from '@mikro-orm/core';
import {
  InboxSchema,
  WalletSchema,
  WagerSchema,
  LedgerSchema,
  OutboxSchema,
  type WagerRecord,
  type WalletRecord,
} from '../../database/persistence/records.js';
import {
  walletFromRecord,
  wagerFromRecord,
  wagerToRecord,
  ledgerToRecord,
} from '../../database/persistence/domain-mappers.js';
import { eventToOutbox } from '../../database/persistence/outbox-mapper.js';
import { classifyDatabaseError } from '../../database/database-error.js';
import { DomainError } from '../../shared/domain/domain-error.js';
import { WagerTransaction } from '../domain/wager-transaction.js';
import { WagerTransactionStatus as Status } from '../domain/wager-types.js';
import type { WagerStore, WagerSession } from '../application/wager-store.js';
import {
  WagerApplicationError,
  WagerApplicationErrorCode as ErrorCode,
} from '../application/wager-application-error.js';

@Injectable()
export class MikroOrmWagerStore implements WagerStore, ReferenceRetryStore {
  constructor(private readonly orm: MikroORM) {}

  withLockedWallet<T>(
    walletId: string,
    work: (session: WagerSession) => Promise<T>,
  ): Promise<T> {
    return this.checked(() =>
      this.orm.em.fork().transactional(async (em) => {
        const record = await em.findOne(WalletSchema, walletId, {
          lockMode: LockMode.PESSIMISTIC_WRITE,
        });
        if (!record) throw new WagerApplicationError(ErrorCode.WalletNotFound);
        return work(await this.createSession(em, record));
      }),
    );
  }

  withDueReference<T>(
    work: (pending: PendingReferenceWork) => Promise<T>,
  ): Promise<T | undefined> {
    return this.checked(() =>
      this.orm.em.fork().transactional(async (em) => {
        const schema = em
          .getPlatform()
          .quoteIdentifier(this.orm.config.get('schema')!);
        // Lock wallets first on every financial path. SKIP LOCKED lets other wallets progress.
        const [candidate] = await em
          .getConnection()
          .execute<{ walletId: string; transactionId: string }[]>(
            `
        select w.id as "walletId", t.id as "transactionId"
        from ${schema}.wager_transactions t join ${schema}.wallets w on w.id = t.wallet_id
        where t.status = 'PENDING_REFERENCE'
          and (t.next_reference_attempt_at <= statement_timestamp() or t.reference_expires_at <= statement_timestamp())
        order by least(t.next_reference_attempt_at, t.reference_expires_at), t.created_at, t.id
        limit 1 for update of w skip locked
      `,
            [],
            'all',
            em.getTransactionContext(),
          );
        if (!candidate) return undefined;
        const row = await em.findOne(
          WagerSchema,
          {
            id: candidate.transactionId,
            status: Status.PendingReference,
            $or: [
              { nextReferenceAttemptAt: { $lte: raw('clock_timestamp()') } },
              { referenceExpiresAt: { $lte: raw('clock_timestamp()') } },
            ],
          },
          { lockMode: LockMode.PESSIMISTIC_WRITE },
        );
        if (!row) return undefined;
        const wallet = await em.findOneOrFail(WalletSchema, candidate.walletId);
        const session = await this.createSession(em, wallet, row.createdAt);
        return work({
          session,
          transaction: wagerFromRecord(row, wallet.currency),
          correlationId: row.correlationId,
          schedule: {
            attempts: row.referenceAttempts,
            nextAttemptAt: row.nextReferenceAttemptAt,
            expiresAt: row.referenceExpiresAt!,
          },
        });
      }),
    );
  }

  private async createSession(
    em: EntityManager,
    record: WalletRecord,
    minimumTime = record.updatedAt,
  ): Promise<WagerSession> {
    const wallet = walletFromRecord(record);
    const [clock] = await em
      .getConnection()
      .execute<{ now: Date | string }[]>(
        'select greatest(clock_timestamp(), ?::timestamptz, ?::timestamptz) as now',
        [wallet.updatedAt, minimumTime],
        'all',
        em.getTransactionContext(),
      );
    const now = new Date(clock!.now);
    const metadata = (correlationId: string) => ({
      correlationId,
      updatedAt: now,
      referenceAttempts: 0,
      nextReferenceAttemptAt: null,
      referenceExpiresAt: null,
    });
    const hydrate = (row: WagerRecord) => this.hydrate(em, row);
    const session: WagerSession = {
      wallet,
      now,
      receiveInbox: async (identity) => {
        InboxMessage.receive({ ...identity, receivedAt: now });
        await em
          .createQueryBuilder(InboxSchema)
          .insert({
            ...identity,
            receivedAt: now,
            processedAt: null,
            transactionId: null,
            outcome: null,
          })
          .onConflict()
          .ignore()
          .execute();
        const row = await em.findOneOrFail(InboxSchema, {
          consumerName: identity.consumerName,
          messageId: identity.messageId,
        });
        return InboxMessage.rehydrate({
          ...row,
          processedAt: row.processedAt ?? undefined,
          transactionId: row.transactionId ?? undefined,
          outcome: row.outcome ?? undefined,
        });
      },
      persistInbox: async (message) => {
        await em.nativeUpdate(
          InboxSchema,
          {
            consumerName: message.consumerName,
            messageId: message.messageId,
          },
          {
            processedAt: message.processedAt,
            outcome: message.outcome,
            transactionId: message.transactionId ?? null,
          },
        );
      },
      findIdentity: async (command) => {
        const rows = await em.find(WagerSchema, {
          $or: [
            { idempotencyKey: command.idempotencyKey },
            {
              providerId: command.providerId,
              externalTransactionId: command.externalTransactionId,
            },
          ],
        });
        return Promise.all(rows.map(hydrate));
      },
      reserve: async (transaction, correlationId) => {
        const rows = await em
          .createQueryBuilder(WagerSchema)
          .insert(wagerToRecord(transaction, metadata(correlationId)))
          .onConflict()
          .ignore()
          .returning('id')
          .execute<{ id: string }[]>('all');
        return rows.length === 1;
      },
      findReference: async (providerId, externalTransactionId) => {
        const row = await em.findOne(WagerSchema, {
          providerId,
          externalTransactionId,
        });
        return row ? hydrate(row) : undefined;
      },
      isReversed: async (referenceTransactionId, kind) =>
        (await em.count(WagerSchema, {
          referenceTransactionId,
          kind,
          status: Status.Processed,
        })) > 0,
      persistOutcome: async (input) => {
        if (input.entry) {
          await em.nativeUpdate(WalletSchema, wallet.id, {
            balance: wallet.balance.toString(),
            version: wallet.version,
            updatedAt: wallet.updatedAt,
          });
          await em.insert(LedgerSchema, ledgerToRecord(input.entry));
        }
        const state = wagerToRecord(input.transaction, {
          ...metadata(input.correlationId),
          ...(input.schedule
            ? {
                referenceAttempts: input.schedule.attempts,
                nextReferenceAttemptAt: input.schedule.nextAttemptAt,
                referenceExpiresAt: input.schedule.expiresAt,
              }
            : {}),
        });
        await em.nativeUpdate(WagerSchema, input.transaction.id, state);
        for (const event of input.events)
          await em.insert(
            OutboxSchema,
            eventToOutbox(event, input.transaction.id),
          );
      },
    };
    return session;
  }

  findById(id: string) {
    return this.find({ id });
  }
  findByExternal(providerId: string, externalTransactionId: string) {
    return this.find({ providerId, externalTransactionId });
  }
  private find(
    where: FilterQuery<WagerRecord>,
  ): Promise<WagerTransaction | undefined> {
    return this.checked(async () => {
      const em = this.orm.em.fork();
      const row = await em.findOne(WagerSchema, where);
      return row ? this.hydrate(em, row) : undefined;
    });
  }
  private async hydrate(
    em: EntityManager,
    row: WagerRecord,
  ): Promise<WagerTransaction> {
    const owner = await em.findOneOrFail(WalletSchema, row.walletId);
    return wagerFromRecord(row, owner.currency);
  }
  private async checked<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof WagerApplicationError) throw error;
      const classification = classifyDatabaseError(error);
      throw new WagerApplicationError(
        classification.kind === 'transient'
          ? ErrorCode.InfrastructureUnavailable
          : ErrorCode.PersistenceFailure,
        error instanceof DomainError ? error.code : classification.code,
      );
    }
  }
}
