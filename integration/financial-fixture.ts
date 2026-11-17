import { MikroORM, type EntityManager } from '@mikro-orm/postgresql';
import { LockMode } from '@mikro-orm/core';
import { randomUUID } from 'node:crypto';
import { createOrmOptions } from '../src/database/orm-options.js';
import {
  WalletSchema,
  WagerSchema,
  LedgerSchema,
  OutboxSchema,
  type WagerRecord,
} from '../src/database/persistence/records.js';
import {
  walletToRecord,
  walletFromRecord,
  ledgerToRecord,
  wagerToRecord,
  wagerFromRecord,
} from '../src/database/persistence/domain-mappers.js';
import { Wallet } from '../src/wallets/domain/wallet.js';
import { WalletLedgerEntry } from '../src/wallets/domain/wallet-ledger-entry.js';
import { WagerTransaction } from '../src/wagering/domain/wager-transaction.js';
import { Money } from '../src/shared/domain/money.js';
import { TransactionFailureCode } from '../src/shared/domain/transaction-failure-code.js';
import {
  LedgerDirection,
  WagerTransactionKind as Kind,
} from '../src/wagering/domain/wager-types.js';

export const at = new Date('2026-11-16T00:00:00.000Z');
export const amount = (value: string, currency = 'BRL') =>
  Money.from({ amount: value, currency });
export const metadata = {
  correlationId: 'integration',
  updatedAt: at,
  referenceAttempts: 0,
  nextReferenceAttemptAt: null,
  referenceExpiresAt: null,
};
export function pending(
  walletId: string,
  playerId: string,
  overrides: Partial<WagerRecord> = {},
): WagerRecord {
  const tx = WagerTransaction.create({
    id: randomUUID(),
    walletId,
    playerId,
    providerId: 'provider',
    externalTransactionId: randomUUID(),
    idempotencyKey: randomUUID(),
    payloadHash: 'a'.repeat(64),
    roundId: 'round',
    gameId: 'game',
    kind: Kind.Bet,
    money: amount('1'),
    createdAt: at,
  });
  return { ...wagerToRecord(tx, metadata), ...overrides };
}
export async function sql(
  em: EntityManager,
  query: string,
  params: unknown[] = [],
) {
  return em
    .getConnection()
    .execute(query, params, 'all', em.getTransactionContext());
}
export async function event(
  em: EntityManager,
  tx: WagerTransaction,
  type: string,
  entry?: WalletLedgerEntry,
) {
  const id = randomUUID();
  const data = entry
    ? {
        transactionId: tx.id,
        walletId: tx.walletId,
        direction: entry.direction,
        money: entry.money.toJSON(),
        balanceBefore: entry.balanceBefore.toJSON(),
        balanceAfter: entry.balanceAfter.toJSON(),
        walletVersion: entry.walletVersion,
      }
    : {
        transactionId: tx.id,
        ...(tx.failureCode ? { failureCode: tx.failureCode } : {}),
      };
  await em.insert(OutboxSchema, {
    id,
    transactionId: tx.id,
    aggregateId: tx.walletId,
    eventType: type,
    eventVersion: 1,
    payload: {
      eventId: id,
      eventType: type,
      aggregateId: tx.walletId,
      version: 1,
      correlationId: 'integration',
      occurredAt: at.toISOString(),
      data,
    },
    occurredAt: at,
    attempts: 0,
    nextAttemptAt: at,
    claimToken: null,
    claimedUntil: null,
    publishedAt: null,
    lastErrorCode: null,
  });
}
export async function createFinancialFixture() {
  const schema = `finance_test_${randomUUID().replaceAll('-', '')}`;
  const options = createOrmOptions(process.env.DATABASE_URL ?? '', 'migration');
  const orm = await MikroORM.init({
    ...options,
    schema,
    logger: () => undefined,
    migrations: { ...options.migrations, schema, snapshot: false },
  });
  const connection = orm.em.getConnection();
  await connection.execute(`create schema "${schema}"`);
  try {
    await orm.migrator.up();
  } catch (error) {
    await connection.execute(`drop schema "${schema}" cascade`);
    await orm.close(true);
    throw error;
  }
  const transaction = <T>(work: (em: EntityManager) => Promise<T>) =>
    orm.em.fork().transactional(async (em) => {
      await sql(em, `set local search_path to "${schema}", public`);
      return work(em);
    });
  return {
    orm,
    schema,
    transaction,
    async close() {
      try {
        await connection.execute(`drop schema "${schema}" cascade`);
      } finally {
        await orm.close(true);
      }
    },
    async open(value = '100.00') {
      const wallet = Wallet.open({
        id: randomUUID(),
        playerId: randomUUID(),
        initialBalance: amount(value),
        at,
      });
      await transaction(async (em) => {
        await em.insert(WalletSchema, walletToRecord(wallet));
        if (wallet.balance.isPositive()) {
          const tx = WagerTransaction.opening({
            id: randomUUID(),
            walletId: wallet.id,
            playerId: wallet.playerId,
            money: wallet.balance,
            payloadHash: 'a'.repeat(64),
            createdAt: at,
          });
          tx.markProcessed(
            undefined,
            { balance: wallet.balance, walletVersion: 1 },
            at,
          );
          const entry = WalletLedgerEntry.create({
            id: randomUUID(),
            walletId: wallet.id,
            transactionId: tx.id,
            walletVersion: 1,
            direction: LedgerDirection.Credit,
            money: wallet.balance,
            balanceBefore: amount('0'),
            balanceAfter: wallet.balance,
            createdAt: at,
          });
          await em.insert(WagerSchema, wagerToRecord(tx, metadata));
          await em.insert(LedgerSchema, ledgerToRecord(entry));
          await event(em, tx, 'WagerTransactionProcessed');
          await event(em, tx, 'WalletBalanceChanged', entry);
        }
      });
      return wallet;
    },
    async apply(
      walletId: string,
      kind: Kind,
      value: string,
      reference?: WagerTransaction,
      reject?: TransactionFailureCode,
    ) {
      return transaction(async (em) => {
        const record = await em.findOneOrFail(WalletSchema, walletId, {
          lockMode: LockMode.PESSIMISTIC_WRITE,
        });
        const wallet = walletFromRecord(record);
        const tx = WagerTransaction.create({
          id: randomUUID(),
          providerId: 'provider',
          externalTransactionId: randomUUID(),
          idempotencyKey: randomUUID(),
          payloadHash: 'a'.repeat(64),
          walletId,
          playerId: wallet.playerId,
          roundId: 'round',
          gameId: 'game',
          kind,
          money: amount(value),
          referenceExternalTransactionId: reference?.externalTransactionId,
          createdAt: at,
        });
        let entry;
        if (reject)
          tx.reject(
            reject,
            { balance: wallet.balance, walletVersion: wallet.version },
            at,
          );
        else
          entry = wallet.apply(tx, {
            ledgerEntryId: randomUUID(),
            reference,
            at,
          });
        await em.insert(WagerSchema, wagerToRecord(tx, metadata));
        if (entry) {
          await em.nativeUpdate(
            WalletSchema,
            wallet.id,
            walletToRecord(wallet),
          );
          await em.insert(LedgerSchema, ledgerToRecord(entry));
          await event(em, tx, 'WalletBalanceChanged', entry);
        }
        await event(
          em,
          tx,
          reject ? 'WagerTransactionRejected' : 'WagerTransactionProcessed',
        );
        const loaded = await em.findOneOrFail(WagerSchema, tx.id);
        return wagerFromRecord(loaded, wallet.currency);
      });
    },
  };
}
