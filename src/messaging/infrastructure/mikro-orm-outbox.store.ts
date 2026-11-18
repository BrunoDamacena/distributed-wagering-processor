import { Injectable } from '@nestjs/common';
import { LockMode, raw } from '@mikro-orm/core';
import { MikroORM, type EntityManager } from '@mikro-orm/postgresql';
import { randomUUID } from 'node:crypto';
import { OutboxSchema } from '../../database/persistence/records.js';
import { OutboxMessage } from '../domain/outbox-message.js';
import { OUTBOX_LEASE_MS } from '../application/outbox-policy.js';
import {
  OutboxFailureCode,
  type OutboxStore,
} from '../application/outbox-ports.js';

@Injectable()
export class MikroOrmOutboxStore implements OutboxStore {
  constructor(private readonly orm: MikroORM) {}

  async claim(): Promise<OutboxMessage | undefined> {
    return this.orm.em.fork().transactional(async (em) => {
      const table = `${em.getPlatform().quoteIdentifier(this.orm.config.get('schema')!)}.outbox_messages`;
      // One unpublished head per wallet: a retry/lease blocks its later rows, not other wallets.
      const [candidate] = await em.getConnection().execute<{ id: string }[]>(
        `
        select o.id from ${table} o
        where o.published_at is null and o.next_attempt_at <= statement_timestamp()
          and (o.claimed_until is null or o.claimed_until <= statement_timestamp())
          and not exists (select 1 from ${table} prior
            where prior.aggregate_id = o.aggregate_id and prior.published_at is null
              and (prior.occurred_at, prior.id) < (o.occurred_at, o.id))
        order by o.occurred_at, o.id limit 1 for update of o skip locked
      `,
        [],
        'all',
        em.getTransactionContext(),
      );
      if (!candidate) return undefined;
      const row = await em.findOneOrFail(OutboxSchema, candidate.id);
      const message = OutboxMessage.rehydrate(row);
      message.claim(randomUUID(), await this.databaseTime(em), OUTBOX_LEASE_MS);
      const state = message.snapshot();
      await em.nativeUpdate(OutboxSchema, message.id, {
        claimToken: state.claimToken,
        claimedUntil: state.claimedUntil,
        attempts: state.attempts,
      });
      return message;
    });
  }
  markPublished(message: OutboxMessage): Promise<boolean> {
    return this.settle(message, (current, token, now) =>
      current.markPublished(token, now),
    );
  }
  scheduleRetry(message: OutboxMessage): Promise<boolean> {
    return this.settle(message, (current, token, now) =>
      current.scheduleRetry(token, now, OutboxFailureCode.PublishFailed),
    );
  }
  private async settle(
    claim: OutboxMessage,
    transition: (current: OutboxMessage, token: string, now: Date) => void,
  ): Promise<boolean> {
    const token = claim.claimToken;
    if (!token) return false;
    return this.orm.em.fork().transactional(async (em) => {
      const row = await em.findOne(
        OutboxSchema,
        { id: claim.id, claimToken: token, publishedAt: null },
        { lockMode: LockMode.PESSIMISTIC_WRITE },
      );
      if (!row) return false;
      const current = OutboxMessage.rehydrate(row);
      const now = await this.databaseTime(em);
      if (!current.ownsLease(token, now)) return false;
      transition(current, token, now);
      const state = current.snapshot();
      const changed = await em.nativeUpdate(
        OutboxSchema,
        {
          id: claim.id,
          claimToken: token,
          publishedAt: null,
          claimedUntil: { $gt: raw('clock_timestamp()') },
        },
        {
          publishedAt: state.publishedAt,
          nextAttemptAt: state.nextAttemptAt,
          claimToken: state.claimToken,
          claimedUntil: state.claimedUntil,
          lastErrorCode: state.lastErrorCode,
        },
      );
      return changed === 1;
    });
  }
  private async databaseTime(em: EntityManager): Promise<Date> {
    const [row] = await em
      .getConnection()
      .execute<{ now: string | Date }[]>(
        'select clock_timestamp() as now',
        [],
        'all',
        em.getTransactionContext(),
      );
    return new Date(row!.now);
  }
  async stats(): Promise<{ pending: number; lagSeconds: number }> {
    const em = this.orm.em.fork();
    const schema = em
      .getPlatform()
      .quoteIdentifier(this.orm.config.get('schema')!);
    const [row] = await em.getConnection().execute<
      { pending: string; lag: string }[]
    >(`
      select count(*)::text as pending,
        greatest(0, coalesce(extract(epoch from (statement_timestamp() - min(occurred_at))), 0))::text as lag
      from ${schema}.outbox_messages where published_at is null
    `);
    return { pending: Number(row!.pending), lagSeconds: Number(row!.lag) };
  }
}
