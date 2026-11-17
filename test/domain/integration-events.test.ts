import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { Money } from '../../src/shared/domain/money.js';
import { hashCanonicalPayload } from '../../src/shared/domain/canonical-payload.js';
import { Wallet } from '../../src/wallets/domain/wallet.js';
import { WalletLedgerEntry } from '../../src/wallets/domain/wallet-ledger-entry.js';
import { WagerTransaction } from '../../src/wagering/domain/wager-transaction.js';
import { WalletBalanceChanged } from '../../src/wallets/domain/events/wallet-balance-changed.js';
import { WagerTransactionProcessed } from '../../src/wagering/domain/events/wager-transaction-processed.js';
import { LedgerDirection } from '../../src/wagering/domain/wager-types.js';

test('integration events are immutable JSON snapshots with stable IDs and fixed-scale monetary strings', () => {
  const occurredAt = new Date('2026-11-16T00:00:00Z');
  const wallet = Wallet.open({
    id: randomUUID(),
    playerId: randomUUID(),
    initialBalance: Money.from({ amount: '25', currency: 'BRL' }),
    at: occurredAt,
  });
  const transaction = WagerTransaction.opening({
    id: randomUUID(),
    walletId: wallet.id,
    playerId: wallet.playerId,
    money: wallet.balance,
    payloadHash: 'a'.repeat(64),
    createdAt: occurredAt,
  });
  const context = { eventId: randomUUID(), correlationId: 'test', occurredAt };
  expect(() => WagerTransactionProcessed.from(transaction, context)).toThrow(
    'TRANSACTION_NOT_PROCESSED',
  );
  transaction.markProcessed(
    undefined,
    { balance: wallet.balance, walletVersion: 1 },
    occurredAt,
  );
  const entry = WalletLedgerEntry.create({
    id: randomUUID(),
    walletId: wallet.id,
    transactionId: transaction.id,
    walletVersion: 1,
    direction: LedgerDirection.Credit,
    money: wallet.balance,
    balanceBefore: Money.zero('BRL'),
    balanceAfter: wallet.balance,
    createdAt: occurredAt,
  });
  const event = WalletBalanceChanged.from(wallet, entry, context);
  const serialized = event.toJSON();
  serialized.data.money.amount = '999.00';
  occurredAt.setFullYear(2000);
  expect(event.toJSON().data.money.amount).toBe('25.00');
  expect(event.toJSON().eventId).toBe(context.eventId);
  expect(event.toJSON().occurredAt).toBe('2026-11-16T00:00:00.000Z');
  expect(Object.isFrozen(event.data.money)).toBe(true);
  expect(
    WagerTransactionProcessed.from(transaction, context).toJSON().data.balance
      .amount,
  ).toBe('25.00');
});

test('canonical hashing sorts nested keys and preserves array order', () => {
  expect(
    hashCanonicalPayload({
      money: { amount: '1.00', currency: 'BRL' },
      walletId: 'w',
    }),
  ).toBe(
    hashCanonicalPayload({
      walletId: 'w',
      money: { currency: 'BRL', amount: '1.00' },
    }),
  );
  expect(hashCanonicalPayload({ values: ['a', 'b'] })).not.toBe(
    hashCanonicalPayload({ values: ['b', 'a'] }),
  );
});
