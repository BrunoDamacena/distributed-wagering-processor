import { Money } from '../../shared/domain/money.js';
import { Wallet } from '../../wallets/domain/wallet.js';
import { WalletLedgerEntry } from '../../wallets/domain/wallet-ledger-entry.js';
import { WagerTransaction } from '../../wagering/domain/wager-transaction.js';
import type { WalletRecord, WagerRecord, LedgerRecord } from './records.js';

export function walletToRecord(wallet: Wallet): WalletRecord {
  return {
    id: wallet.id,
    playerId: wallet.playerId,
    currency: wallet.currency,
    balance: wallet.balance.toString(),
    version: wallet.version,
    createdAt: wallet.createdAt,
    updatedAt: wallet.updatedAt,
  };
}
export function walletFromRecord(record: WalletRecord): Wallet {
  return Wallet.rehydrate({
    ...record,
    balance: Money.rehydrate({
      amount: record.balance,
      currency: record.currency,
    }),
  });
}
export function ledgerToRecord(entry: WalletLedgerEntry): LedgerRecord {
  return {
    id: entry.id,
    walletId: entry.walletId,
    transactionId: entry.transactionId,
    walletVersion: entry.walletVersion,
    direction: entry.direction,
    amount: entry.money.toString(),
    currency: entry.money.currency,
    balanceBefore: entry.balanceBefore.toString(),
    balanceAfter: entry.balanceAfter.toString(),
    createdAt: entry.createdAt,
  };
}
export function ledgerFromRecord(record: LedgerRecord): WalletLedgerEntry {
  const money = (amount: string) =>
    Money.rehydrate({ amount, currency: record.currency });
  return WalletLedgerEntry.rehydrate({
    ...record,
    money: money(record.amount),
    balanceBefore: money(record.balanceBefore),
    balanceAfter: money(record.balanceAfter),
  });
}

export interface WagerPersistenceMetadata {
  correlationId: string;
  updatedAt: Date;
  referenceAttempts: number;
  nextReferenceAttemptAt: Date | null;
  referenceExpiresAt: Date | null;
}
export function createWagerPersistenceMetadata(
  correlationId: string,
  updatedAt: Date,
): WagerPersistenceMetadata {
  return {
    correlationId,
    updatedAt,
    referenceAttempts: 0,
    nextReferenceAttemptAt: null,
    referenceExpiresAt: null,
  };
}
export function wagerToRecord(
  transaction: WagerTransaction,
  metadata: WagerPersistenceMetadata,
): WagerRecord {
  return {
    ...metadata,
    id: transaction.id,
    walletId: transaction.walletId,
    providerId: transaction.providerId,
    externalTransactionId: transaction.externalTransactionId,
    idempotencyKey: transaction.idempotencyKey,
    payloadHash: transaction.payloadHash,
    playerId: transaction.playerId,
    roundId: transaction.roundId ?? null,
    gameId: transaction.gameId ?? null,
    kind: transaction.kind,
    amount: transaction.money.toString(),
    currency: transaction.money.currency,
    referenceExternalTransactionId:
      transaction.referenceExternalTransactionId ?? null,
    referenceTransactionId: transaction.referenceTransactionId ?? null,
    status: transaction.status,
    failureCode: transaction.failureCode ?? null,
    resultBalance: transaction.result?.balance.toString() ?? null,
    resultWalletVersion: transaction.result?.walletVersion ?? null,
    processedAt: transaction.processedAt ?? null,
    terminalAt: transaction.terminalAt ?? null,
    createdAt: transaction.createdAt,
  };
}
/** Result balance is denominated in immutable wallet currency, even for a rejected currency mismatch. */
export function wagerFromRecord(
  record: WagerRecord,
  walletCurrency: string,
): WagerTransaction {
  return WagerTransaction.rehydrate({
    ...record,
    money: Money.rehydrate({
      amount: record.amount,
      currency: record.currency,
    }),
    roundId: record.roundId ?? undefined,
    gameId: record.gameId ?? undefined,
    referenceExternalTransactionId:
      record.referenceExternalTransactionId ?? undefined,
    referenceTransactionId: record.referenceTransactionId ?? undefined,
    failureCode: record.failureCode ?? undefined,
    processedAt: record.processedAt ?? undefined,
    terminalAt: record.terminalAt ?? undefined,
    result:
      record.resultBalance === null
        ? undefined
        : {
            balance: Money.rehydrate({
              amount: record.resultBalance,
              currency: walletCurrency,
            }),
            walletVersion: record.resultWalletVersion!,
          },
  });
}
