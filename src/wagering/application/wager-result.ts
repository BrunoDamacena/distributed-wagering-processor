import type { WagerTransaction } from '../domain/wager-transaction.js';

export function wagerResult(tx: WagerTransaction, replay: boolean) {
  return {
    transactionId: tx.id,
    status: tx.status,
    ...(tx.result
      ? {
          balance: tx.result.balance.toJSON(),
          walletVersion: tx.result.walletVersion,
        }
      : {}),
    ...(tx.failureCode ? { failureCode: tx.failureCode } : {}),
    idempotentReplay: replay,
  };
}
export function transactionView(tx: WagerTransaction) {
  const { idempotentReplay: _replay, ...result } = wagerResult(tx, false);
  return {
    ...result,
    walletId: tx.walletId,
    playerId: tx.playerId,
    providerId: tx.providerId,
    externalTransactionId: tx.externalTransactionId,
    roundId: tx.roundId,
    gameId: tx.gameId,
    kind: tx.kind,
    money: tx.money.toJSON(),
    referenceExternalTransactionId: tx.referenceExternalTransactionId,
    referenceTransactionId: tx.referenceTransactionId,
    createdAt: tx.createdAt.toISOString(),
    processedAt: tx.processedAt?.toISOString(),
    terminalAt: tx.terminalAt?.toISOString(),
  };
}
