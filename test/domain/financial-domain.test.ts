import { describe, expect, test } from 'bun:test';
import { Money } from '../../src/shared/domain/money.js';
import { Wallet } from '../../src/wallets/domain/wallet.js';
import { WalletLedgerEntry } from '../../src/wallets/domain/wallet-ledger-entry.js';
import {
  WagerTransaction,
  type WagerInput,
} from '../../src/wagering/domain/wager-transaction.js';
import { TransactionFailureCode } from '../../src/shared/domain/transaction-failure-code.js';
import {
  LedgerDirection,
  WagerTransactionKind as Kind,
  WagerTransactionStatus as Status,
} from '../../src/wagering/domain/wager-types.js';

const at = new Date('2026-11-16T00:00:00Z');
const money = (amount: string, currency = 'BRL') =>
  Money.from({ amount, currency });
const wallet = (amount = '100.00') =>
  Wallet.open({
    id: 'wallet-1',
    playerId: 'player-1',
    initialBalance: money(amount),
    at,
  });
const wager = (overrides: Partial<WagerInput> = {}) =>
  WagerTransaction.create({
    id: 'bet-1',
    providerId: 'provider-1',
    externalTransactionId: 'external-1',
    idempotencyKey: 'key-1',
    payloadHash: 'a'.repeat(64),
    walletId: 'wallet-1',
    playerId: 'player-1',
    roundId: 'round-1',
    gameId: 'game-1',
    kind: Kind.Bet,
    money: money('25.00'),
    createdAt: at,
    ...overrides,
  });
const apply = (w: Wallet, tx: WagerTransaction, reference?: WagerTransaction) =>
  w.apply(tx, { ledgerEntryId: `entry-${tx.id}`, at, reference });
const reversal = (
  kind: Kind,
  reference: WagerTransaction,
  overrides: Partial<WagerInput> = {},
) =>
  wager({
    id: `${kind}-${reference.id}`,
    externalTransactionId: `${kind}-${reference.externalTransactionId}`,
    idempotencyKey: `${kind}-${reference.id}`,
    kind,
    money: reference.money,
    referenceExternalTransactionId: reference.externalTransactionId,
    ...overrides,
  });

describe('Wallet and financial operations', () => {
  test('opens at version one, isolates dates and rejects negative initial balances', () => {
    const source = new Date(at);
    const w = Wallet.open({
      id: 'w',
      playerId: 'p',
      initialBalance: money('0'),
      at: source,
    });
    source.setFullYear(2000);
    w.createdAt.setFullYear(2000);
    expect(w.createdAt.toISOString()).toBe(at.toISOString());
    expect(w.balance.isZero()).toBe(true);
    expect(w.version).toBe(1);
    expect(() =>
      Wallet.open({
        id: 'w',
        playerId: 'p',
        initialBalance: money('1').negate(),
        at,
      }),
    ).toThrow('NEGATIVE_INITIAL_BALANCE');
  });
  test('BET, WIN and LOSS preserve ledger arithmetic and original result snapshots', () => {
    const w = wallet();
    const bet = wager();
    const entry = apply(w, bet)!;
    expect(entry.direction).toBe(LedgerDirection.Debit);
    expect(entry.balanceBefore.toString()).toBe('100.00');
    expect(entry.balanceAfter.toString()).toBe('75.00');
    expect(entry.isBalanced()).toBe(true);
    expect(w.version).toBe(2);
    expect(bet.status).toBe(Status.Processed);
    const win = wager({ id: 'win', kind: Kind.Win, money: money('50') });
    expect(apply(w, win)?.direction).toBe(LedgerDirection.Credit);
    const loss = wager({ id: 'loss', kind: Kind.Loss, money: money('0') });
    expect(apply(w, loss)).toBeUndefined();
    expect(loss.status).toBe(Status.Processed);
    expect(w.balance.toString()).toBe('125.00');
    expect(w.version).toBe(3);
    expect(bet.result?.balance.toString()).toBe('75.00');
    expect(bet.result?.walletVersion).toBe(2);
    expect(() => apply(w, bet)).toThrow('INVALID_TRANSACTION_STATE');
    expect(w.balance.toString()).toBe('125.00');
  });
  test('insufficient funds leaves both aggregates unchanged; rejection is explicit', () => {
    const w = wallet('10');
    const bet = wager();
    expect(() => apply(w, bet)).toThrow(
      TransactionFailureCode.InsufficientFunds,
    );
    expect(w.balance.toString()).toBe('10.00');
    expect(w.version).toBe(1);
    expect(bet.status).toBe(Status.Pending);
    bet.reject(
      TransactionFailureCode.InsufficientFunds,
      { balance: w.balance, walletVersion: w.version },
      at,
    );
    expect(bet.status).toBe(Status.Rejected);
    expect(bet.processedAt).toBeUndefined();
    expect(bet.terminalAt).toEqual(at);
  });
  test('REFUND reverses a BET; ROLLBACK can reverse a REFUND', () => {
    const w = wallet();
    const bet = wager();
    apply(w, bet);
    const refund = reversal(Kind.Refund, bet);
    expect(apply(w, refund, bet)?.direction).toBe(LedgerDirection.Credit);
    expect(w.balance.toString()).toBe('100.00');
    const rollback = reversal(Kind.Rollback, refund);
    expect(apply(w, rollback, refund)?.direction).toBe(LedgerDirection.Debit);
    expect(w.balance.toString()).toBe('75.00');
    expect(rollback.referenceTransactionId).toBe(refund.id);
  });
  test('ROLLBACK credits a BET and debits a WIN; unfunded reversal has its own code', () => {
    const w = wallet();
    const bet = wager();
    apply(w, bet);
    expect(apply(w, reversal(Kind.Rollback, bet), bet)?.direction).toBe(
      LedgerDirection.Credit,
    );
    const win = wager({
      id: 'win',
      externalTransactionId: 'win-ext',
      kind: Kind.Win,
      money: money('200'),
    });
    apply(w, win);
    apply(w, wager({ id: 'spend', money: money('250') }));
    const rollback = reversal(Kind.Rollback, win);
    expect(() => apply(w, rollback, win)).toThrow(
      TransactionFailureCode.ReversalInsufficientFunds,
    );
    expect(w.balance.toString()).toBe('50.00');
    expect(rollback.status).toBe(Status.Pending);
  });
  test('ownership, currency and overflow errors never change a wallet', () => {
    const w = wallet('999999999999999999.99');
    for (const [tx, code] of [
      [wager({ playerId: 'another' }), TransactionFailureCode.PlayerMismatch],
      [
        wager({ money: money('1', 'USD') }),
        TransactionFailureCode.CurrencyMismatch,
      ],
      [
        wager({ kind: Kind.Win, money: money('0.01') }),
        TransactionFailureCode.BalanceLimitExceeded,
      ],
    ] as const) {
      expect(() => apply(w, tx)).toThrow(code);
      expect(tx.status).toBe(Status.Pending);
      expect(w.version).toBe(1);
    }
  });
  test('invalid entry metadata and version overflow do not partially mutate aggregates', () => {
    const w = wallet();
    const tx = wager();
    expect(() => w.apply(tx, { ledgerEntryId: '', at })).toThrow(
      'INVALID_IDENTIFIER',
    );
    expect(w.balance.toString()).toBe('100.00');
    expect(tx.status).toBe(Status.Pending);
    const maxVersion = Wallet.rehydrate({
      id: w.id,
      playerId: w.playerId,
      currency: w.currency,
      balance: w.balance,
      version: 2147483647,
      createdAt: at,
      updatedAt: at,
    });
    expect(() => apply(maxVersion, tx)).toThrow('INVALID_WALLET_VERSION');
    expect(tx.status).toBe(Status.Pending);
    expect(maxVersion.balance.toString()).toBe('100.00');
  });
});

describe('WagerTransaction rules', () => {
  test('missing and pending references can wait; processed references resume the operation', () => {
    const bet = wager();
    const refund = reversal(Kind.Refund, bet);
    expect(() => refund.ledgerDirectionFor()).toThrow(
      TransactionFailureCode.ReferenceNotFound,
    );
    expect(() => refund.ledgerDirectionFor(bet)).toThrow(
      TransactionFailureCode.ReferenceNotProcessed,
    );
    refund.markPendingReference();
    expect(refund.status).toBe(Status.PendingReference);
    const w = wallet();
    apply(w, bet);
    apply(w, refund, bet);
    expect(refund.status).toBe(Status.Processed);
    expect(w.balance.toString()).toBe('100.00');
  });
  test('rejects mismatched reference context, amount, and kind', () => {
    const w = wallet();
    const bet = wager();
    apply(w, bet);
    for (const changes of [
      { providerId: 'other' },
      { playerId: 'other' },
      { walletId: 'other' },
      { roundId: 'other' },
      { money: money('25', 'USD') },
    ]) {
      expect(() =>
        reversal(Kind.Refund, bet, changes).ledgerDirectionFor(bet),
      ).toThrow(TransactionFailureCode.ReferenceContextMismatch);
    }
    expect(() =>
      reversal(Kind.Refund, bet, { money: money('1') }).ledgerDirectionFor(bet),
    ).toThrow(TransactionFailureCode.ReferenceAmountMismatch);
    const win = wager({
      id: 'win',
      externalTransactionId: 'win',
      kind: Kind.Win,
    });
    apply(w, win);
    expect(() => reversal(Kind.Refund, win).ledgerDirectionFor(win)).toThrow(
      TransactionFailureCode.InvalidReferenceKind,
    );
    const loss = wager({
      id: 'loss',
      externalTransactionId: 'loss',
      kind: Kind.Loss,
    });
    apply(w, loss);
    expect(() =>
      reversal(Kind.Rollback, loss).ledgerDirectionFor(loss),
    ).toThrow(TransactionFailureCode.InvalidReferenceKind);
    expect(
      reversal(Kind.Win, bet, { money: money('90') }).ledgerDirectionFor(bet),
    ).toBe(LedgerDirection.Credit);
  });
  test('enforces external kind, amount, hash, reference and internal namespace rules', () => {
    for (const overrides of [
      { kind: Kind.Opening },
      { providerId: '__internal__' },
      { idempotencyKey: '__internal__:foo' },
      { money: money('0') },
      { payloadHash: 'bad' },
      { kind: Kind.Refund },
      { referenceExternalTransactionId: 'another' },
      { kind: Kind.Win, referenceExternalTransactionId: 'external-1' },
    ])
      expect(() => wager(overrides)).toThrow();
    const opening = WagerTransaction.opening({
      id: 'opening',
      walletId: 'wallet-1',
      playerId: 'player-1',
      money: money('100'),
      payloadHash: 'a'.repeat(64),
      createdAt: at,
    });
    expect(opening.kind).toBe(Kind.Opening);
    expect(opening.providerId).toBe('__internal__');
    expect(() => apply(wallet(), opening)).toThrow(
      'OPENING_REQUIRES_CREATION_FLOW',
    );
    expect(wager().matchesPayload('a'.repeat(64))).toBe(true);
    expect(wager().matchesPayload('b'.repeat(64))).toBe(false);
  });
  test('failed transition validation cannot leave partial processing state', () => {
    const w = wallet();
    const tx = wager({ createdAt: new Date('2026-11-17T00:00:00Z') });
    expect(() => apply(w, tx)).toThrow('INVALID_TRANSITION_TIME');
    expect(tx.status).toBe(Status.Pending);
    expect(w.version).toBe(1);
    expect(w.balance.toString()).toBe('100.00');
    const refund = reversal(Kind.Refund, wager());
    expect(() =>
      refund.markProcessed(
        undefined,
        { balance: money('100'), walletVersion: 2 },
        at,
      ),
    ).toThrow('INVALID_RESOLVED_REFERENCE');
    expect(refund.status).toBe(Status.Pending);
    expect(() => wager().markPendingReference()).toThrow('REFERENCE_REQUIRED');
  });

  test('all terminal statuses reject every later transition', () => {
    for (const terminal of [Status.Processed, Status.Rejected, Status.Failed]) {
      const tx = wager();
      const result = { balance: money('75'), walletVersion: 2 };
      if (terminal === Status.Processed)
        tx.markProcessed(undefined, result, at);
      else if (terminal === Status.Rejected)
        tx.reject(TransactionFailureCode.InsufficientFunds, result, at);
      else tx.fail(TransactionFailureCode.InfrastructureFailure, result, at);
      tx.terminalAt?.setFullYear(2000);
      expect(tx.terminalAt).toEqual(at);
      for (const change of [
        () => tx.markPendingReference(),
        () => tx.markProcessed(undefined, result, at),
        () => tx.reject(TransactionFailureCode.InsufficientFunds, result, at),
        () => tx.fail(TransactionFailureCode.InfrastructureFailure, result, at),
      ]) {
        expect(change).toThrow('INVALID_TRANSACTION_STATE');
      }
    }
  });
  test('rehydrates terminal state without replaying transitions', () => {
    const tx = WagerTransaction.rehydrate({
      id: 'old',
      providerId: 'p',
      externalTransactionId: 'e',
      idempotencyKey: 'k',
      payloadHash: 'a'.repeat(64),
      walletId: 'w',
      playerId: 'p',
      kind: Kind.Bet,
      money: money('25'),
      createdAt: at,
      status: Status.Processed,
      result: { balance: money('75'), walletVersion: 2 },
      processedAt: at,
      terminalAt: at,
    });
    expect(tx.status).toBe(Status.Processed);
    expect(tx.result?.balance.toString()).toBe('75.00');
    expect(() => tx.markPendingReference()).toThrow(
      'INVALID_TRANSACTION_STATE',
    );
  });
});

describe('WalletLedgerEntry', () => {
  test('opening entry is balanced at version one and dates cannot mutate its history', () => {
    const createdAt = new Date(at);
    const entry = WalletLedgerEntry.create({
      id: 'opening',
      walletId: 'wallet-1',
      transactionId: 'opening-tx',
      walletVersion: 1,
      direction: LedgerDirection.Credit,
      money: money('100'),
      balanceBefore: money('0'),
      balanceAfter: money('100'),
      createdAt,
    });
    createdAt.setFullYear(2000);
    entry.createdAt.setFullYear(2001);
    expect(entry.createdAt).toEqual(at);
    expect(entry.isBalanced()).toBe(true);
    expect(Object.isFrozen(entry)).toBe(true);
  });
  test('rejects incorrect arithmetic, zero movements and currency mismatch', () => {
    const state = {
      id: 'entry',
      walletId: 'w',
      transactionId: 'tx',
      walletVersion: 2,
      direction: LedgerDirection.Debit,
      money: money('25'),
      balanceBefore: money('100'),
      balanceAfter: money('75'),
      createdAt: at,
    };
    expect(() =>
      WalletLedgerEntry.create({ ...state, balanceAfter: money('76') }),
    ).toThrow('UNBALANCED_LEDGER_ENTRY');
    expect(() =>
      WalletLedgerEntry.create({ ...state, money: money('0') }),
    ).toThrow('INVALID_LEDGER_ENTRY');
    expect(() =>
      WalletLedgerEntry.create({ ...state, money: money('25', 'USD') }),
    ).toThrow('CURRENCY_MISMATCH');
  });
});
