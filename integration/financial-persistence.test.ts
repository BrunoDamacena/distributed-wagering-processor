import { beforeAll, afterAll, describe, expect, test } from 'bun:test';
import { rejects } from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  createFinancialFixture,
  pending,
  sql,
  at,
  metadata,
  event,
  amount,
} from './financial-fixture.js';
import {
  WalletSchema,
  WagerSchema,
  LedgerSchema,
  InboxSchema,
  OutboxSchema,
} from '../src/database/persistence/records.js';
import {
  walletFromRecord,
  wagerToRecord,
} from '../src/database/persistence/domain-mappers.js';
import { WagerTransaction } from '../src/wagering/domain/wager-transaction.js';
import { TransactionFailureCode } from '../src/shared/domain/transaction-failure-code.js';
import {
  LedgerDirection,
  WagerTransactionKind as Kind,
} from '../src/wagering/domain/wager-types.js';

test('real financial migrations run up / down / up and restore all tables and enforcement', async () => {
  const f = await createFinancialFixture();
  try {
    expect(await f.orm.migrator.getExecuted()).toHaveLength(3);
    await f.orm.migrator.down({ to: 0 });
    const absent = await f.orm.em
      .getConnection()
      .execute('select to_regclass(?)::text as name', [`${f.schema}.wallets`]);
    expect(absent[0]?.name).toBeNull();
    await f.orm.migrator.up();
    expect(await f.orm.migrator.getExecuted()).toHaveLength(3);
    const wallet = await f.open('0');
    await rejects(
      () =>
        f.transaction((em) =>
          sql(em, 'update wallets set balance = 1, version = 2 where id = ?', [
            wallet.id,
          ]),
        ),
      /WALLET_WITHOUT_LEDGER/,
    );
  } finally {
    await f.close();
  }
}, 20000);

describe('financial schema enforcement against real PostgreSQL', () => {
  let f: Awaited<ReturnType<typeof createFinancialFixture>>;
  beforeAll(async () => {
    f = await createFinancialFixture();
  }, 15000);
  afterAll(async () => {
    await f?.close();
  });

  test('ORM mappings preserve large monetary strings and domain round trips', async () => {
    const w = await f.open('9007199254740992.01');
    const stored = await f.orm.em.fork().findOneOrFail(WalletSchema, w.id);
    expect(typeof stored.balance).toBe('string');
    expect(walletFromRecord(stored).balance.toString()).toBe(
      '9007199254740992.01',
    );
    expect(await f.orm.em.fork().count(LedgerSchema, { walletId: w.id })).toBe(
      1,
    );
    expect(
      await f.orm.em.fork().count(OutboxSchema, { aggregateId: w.id }),
    ).toBe(2);
  });
  test('zero opening has no ledger, and first subsequent movement uses version 2', async () => {
    const w = await f.open('0');
    expect(await f.orm.em.fork().count(LedgerSchema, { walletId: w.id })).toBe(
      0,
    );
    await f.apply(w.id, Kind.Win, '5');
    const stored = await f.orm.em.fork().findOneOrFail(WalletSchema, w.id);
    expect(stored.version).toBe(2);
    expect(stored.balance).toBe('5.00');
  });
  test('raw SQL rejects negative, nonfinite, out-of-range and over-scale money without coercion', async () => {
    for (const value of [
      '-0.01',
      'NaN',
      'Infinity',
      '-Infinity',
      '1000000000000000000',
      '1.001',
      '1.000',
    ]) {
      await rejects(
        () => f.transaction((em) => sql(em, 'select ?::money_amount', [value])),
        /money_amount_range/,
      );
    }
  });
  test('wallet ownership is unique and identity cannot be overwritten', async () => {
    const w = await f.open('0');
    await rejects(
      () =>
        f.transaction((em) =>
          sql(em, 'insert into wallets values (?, ?, ?, 0, 1, ?, ?)', [
            randomUUID(),
            w.playerId,
            'BRL',
            at,
            at,
          ]),
        ),
      /uq_wallet_owner/,
    );
    await rejects(
      () =>
        f.transaction((em) =>
          sql(em, 'update wallets set player_id = ? where id = ?', [
            randomUUID(),
            w.id,
          ]),
        ),
      /WALLET_IDENTITY_IMMUTABLE/,
    );
  });
  test('ledger cannot be updated, deleted or truncated', async () => {
    const w = await f.open();
    for (const query of [
      'update wallet_ledger_entries set amount = amount where wallet_id = ?',
      'delete from wallet_ledger_entries where wallet_id = ?',
    ]) {
      await rejects(
        () => f.transaction((em) => sql(em, query, [w.id])),
        /FINANCIAL_HISTORY_IMMUTABLE/,
      );
    }
    await rejects(
      () => f.transaction((em) => sql(em, 'truncate wallet_ledger_entries')),
      /FINANCIAL_HISTORY_IMMUTABLE/,
    );
  });
  test('wallet-only updates fail at commit and roll back', async () => {
    const w = await f.open();
    await rejects(
      () =>
        f.transaction((em) =>
          sql(em, 'update wallets set balance = 90, version = 2 where id = ?', [
            w.id,
          ]),
        ),
      /WALLET_LEDGER_MISMATCH/,
    );
    expect(
      (await f.orm.em.fork().findOneOrFail(WalletSchema, w.id)).balance,
    ).toBe('100.00');
    await rejects(
      () =>
        f.transaction((em) =>
          sql(em, 'update wallets set balance = 90 where id = ?', [w.id]),
        ),
      /INVALID_WALLET_VERSION/,
    );
  });
  test('LOSS and rejection preserve balance/version and have no ledger', async () => {
    const w = await f.open();
    const loss = await f.apply(w.id, Kind.Loss, '0');
    const rejected = await f.apply(
      w.id,
      Kind.Bet,
      '200',
      undefined,
      TransactionFailureCode.InsufficientFunds,
    );
    expect(loss.result?.balance.toString()).toBe('100.00');
    expect(rejected.failureCode).toBe(TransactionFailureCode.InsufficientFunds);
    expect(await f.orm.em.fork().count(LedgerSchema, { walletId: w.id })).toBe(
      1,
    );
    expect(
      (await f.orm.em.fork().findOneOrFail(WalletSchema, w.id)).version,
    ).toBe(1);
  });
  test('terminal rows and accepted operation input are immutable', async () => {
    const w = await f.open();
    const tx = await f.apply(w.id, Kind.Bet, '10');
    await rejects(
      () =>
        f.transaction((em) =>
          sql(
            em,
            "update wager_transactions set status = 'PENDING' where id = ?",
            [tx.id],
          ),
        ),
      /TERMINAL_TRANSACTION_IMMUTABLE/,
    );
    const row = pending(w.id, w.playerId);
    await f.transaction((em) => em.insert(WagerSchema, row));
    await rejects(
      () =>
        f.transaction((em) =>
          sql(em, 'update wager_transactions set amount = 2 where id = ?', [
            row.id,
          ]),
        ),
      /TRANSACTION_INPUT_IMMUTABLE/,
    );
  });
  test('global key and provider/external identity uniqueness arbitrate parallel connections', async () => {
    const a = await f.open('0'),
      b = await f.open('0');
    const key = randomUUID();
    const results = await Promise.allSettled([
      f.transaction((em) =>
        em.insert(
          WagerSchema,
          pending(a.id, a.playerId, { idempotencyKey: key }),
        ),
      ),
      f.transaction((em) =>
        em.insert(
          WagerSchema,
          pending(b.id, b.playerId, { idempotencyKey: key }),
        ),
      ),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
    const external = randomUUID();
    await f.transaction((em) =>
      em.insert(
        WagerSchema,
        pending(a.id, a.playerId, { externalTransactionId: external }),
      ),
    );
    await rejects(
      () =>
        f.transaction((em) =>
          em.insert(
            WagerSchema,
            pending(a.id, a.playerId, { externalTransactionId: external }),
          ),
        ),
      /uq_wager_external/,
    );
  });
  test('both reversal kinds may succeed, repeated same-kind success cannot, and slots never reopen', async () => {
    const w = await f.open();
    const bet = await f.apply(w.id, Kind.Bet, '25');
    const refund = await f.apply(w.id, Kind.Refund, '25', bet);
    await f.apply(w.id, Kind.Rollback, '25', bet);
    expect(
      (await f.orm.em.fork().findOneOrFail(WalletSchema, w.id)).balance,
    ).toBe('125.00');
    await rejects(
      () => f.apply(w.id, Kind.Refund, '25', bet),
      /uq_successful_reversal_per_type/,
    );
    await f.apply(w.id, Kind.Rollback, '25', refund);
    await rejects(
      () => f.apply(w.id, Kind.Refund, '25', bet),
      /uq_successful_reversal_per_type/,
    );
    expect(
      (await f.orm.em.fork().findOneOrFail(WalletSchema, w.id)).balance,
    ).toBe('100.00');
  });
  test('rejected reversal does not consume a successful per-type slot', async () => {
    const w = await f.open();
    const bet = await f.apply(w.id, Kind.Bet, '25');
    await f.apply(
      w.id,
      Kind.Refund,
      '25',
      bet,
      TransactionFailureCode.ReferenceAmountMismatch,
    );
    await f.apply(w.id, Kind.Refund, '25', bet);
    expect(
      (await f.orm.em.fork().findOneOrFail(WalletSchema, w.id)).balance,
    ).toBe('100.00');
  });
  test('missing ledger/outbox on processed operation is rejected atomically', async () => {
    const w = await f.open('0');
    await rejects(
      () =>
        f.transaction(async (em) => {
          const row = pending(w.id, w.playerId, {
            kind: Kind.Win,
            status: 'PROCESSED' as WagerTransaction['status'],
            resultBalance: '1.00',
            resultWalletVersion: 2,
            terminalAt: at,
            processedAt: at,
          });
          await em.insert(WagerSchema, row);
        }),
      /TRANSACTION_LEDGER_MISMATCH/,
    );
    await rejects(
      () =>
        f.transaction(async (em) => {
          const tx = WagerTransaction.create({
            id: randomUUID(),
            walletId: w.id,
            playerId: w.playerId,
            providerId: 'provider',
            externalTransactionId: randomUUID(),
            idempotencyKey: randomUUID(),
            payloadHash: 'a'.repeat(64),
            kind: Kind.Loss,
            roundId: 'round',
            gameId: 'game',
            money: amount('0'),
            createdAt: at,
          });
          tx.markProcessed(
            undefined,
            { balance: amount('0'), walletVersion: 1 },
            at,
          );
          await em.insert(WagerSchema, wagerToRecord(tx, metadata));
        }),
      /REQUIRED_OUTBOX_EVENT_MISSING/,
    );
  });
  test('direct SQL cannot append unbalanced, orphaned or wrong-wallet ledger entries', async () => {
    const w = await f.open();
    const row = pending(w.id, w.playerId);
    await f.transaction((em) => em.insert(WagerSchema, row));
    const ledger = {
      id: randomUUID(),
      walletId: w.id,
      transactionId: row.id,
      walletVersion: 2,
      direction: LedgerDirection.Debit,
      amount: '1.00',
      currency: 'BRL',
      balanceBefore: '100.00',
      balanceAfter: '99.00',
      createdAt: at,
    };
    await rejects(
      () =>
        f.transaction((em) =>
          em.insert(LedgerSchema, { ...ledger, balanceAfter: '98.00' }),
        ),
      /ck_ledger_arithmetic/,
    );
    await rejects(
      () => f.transaction((em) => em.insert(LedgerSchema, ledger)),
      /UNEXPECTED_LEDGER_ENTRY|WALLET_LEDGER_MISMATCH/,
    );
    const other = await f.open();
    await rejects(
      () =>
        f.transaction((em) =>
          em.insert(LedgerSchema, { ...ledger, walletId: other.id }),
        ),
      /fk_ledger_transaction/,
    );
    expect(await f.orm.em.fork().count(LedgerSchema, { walletId: w.id })).toBe(
      1,
    );
  });
  test('reference checks cannot be bypassed by directly writing a processed reversal', async () => {
    const w = await f.open();
    const bet = await f.apply(w.id, Kind.Bet, '25');
    for (const [overrides, expected] of [
      [{ amount: '5.00' }, /REFERENCE_AMOUNT_MISMATCH/],
      [{ roundId: 'another-round' }, /REFERENCE_CONTEXT_MISMATCH/],
    ] as const) {
      await rejects(
        () =>
          f.transaction(async (em) => {
            const row = pending(w.id, w.playerId, {
              kind: Kind.Refund,
              amount: '25.00',
              referenceExternalTransactionId: bet.externalTransactionId,
              referenceTransactionId: bet.id,
              status: 'PROCESSED' as WagerTransaction['status'],
              processedAt: at,
              terminalAt: at,
              resultBalance: '100.00',
              resultWalletVersion: 3,
              ...overrides,
            });
            await em.insert(WagerSchema, row);
          }),
        expected,
      );
    }
    expect(
      (await f.orm.em.fork().findOneOrFail(WalletSchema, w.id)).balance,
    ).toBe('75.00');
  });
  test('deferred ledger and event checks reject independently well-formed but inconsistent rows', async () => {
    const w = await f.open();
    await rejects(
      () =>
        f.transaction(async (em) => {
          const row = pending(w.id, w.playerId, {
            status: 'PROCESSED' as WagerTransaction['status'],
            resultBalance: '99.00',
            resultWalletVersion: 2,
            terminalAt: at,
            processedAt: at,
            amount: '2.00',
          });
          await em.insert(WagerSchema, row);
          await em.nativeUpdate(WalletSchema, w.id, {
            balance: '99.00',
            version: 2,
          });
          await em.insert(LedgerSchema, {
            id: randomUUID(),
            walletId: w.id,
            transactionId: row.id,
            walletVersion: 2,
            direction: LedgerDirection.Debit,
            amount: '1.00',
            currency: 'BRL',
            balanceBefore: '100.00',
            balanceAfter: '99.00',
            createdAt: at,
          });
        }),
      /TRANSACTION_LEDGER_MISMATCH/,
    );
    await rejects(
      () =>
        f.transaction(async (em) => {
          const row = pending(w.id, w.playerId, {
            status: 'PROCESSED' as WagerTransaction['status'],
            resultBalance: '99.00',
            resultWalletVersion: 2,
            terminalAt: at,
            processedAt: at,
          });
          await em.insert(WagerSchema, row);
          await em.nativeUpdate(WalletSchema, w.id, {
            balance: '99.00',
            version: 2,
          });
          await em.insert(LedgerSchema, {
            id: randomUUID(),
            walletId: w.id,
            transactionId: row.id,
            walletVersion: 2,
            direction: LedgerDirection.Debit,
            amount: '1.00',
            currency: 'BRL',
            balanceBefore: '100.00',
            balanceAfter: '99.00',
            createdAt: at,
          });
        }),
      /REQUIRED_OUTBOX_EVENT_MISSING/,
    );
    expect(
      (await f.orm.em.fork().findOneOrFail(WalletSchema, w.id)).balance,
    ).toBe('100.00');
  });

  test('concurrent same-kind reversals produce one success and one rolled-back loser', async () => {
    const w = await f.open();
    const bet = await f.apply(w.id, Kind.Bet, '25');
    const results = await Promise.allSettled([
      f.apply(w.id, Kind.Refund, '25', bet),
      f.apply(w.id, Kind.Refund, '25', bet),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
    expect(
      (await f.orm.em.fork().findOneOrFail(WalletSchema, w.id)).balance,
    ).toBe('100.00');
    expect(await f.orm.em.fork().count(LedgerSchema, { walletId: w.id })).toBe(
      3,
    );
  });

  test('inbox must finalize before commit and then becomes immutable', async () => {
    const message = {
      consumerName: 'test',
      messageId: randomUUID(),
      payloadHash: 'a'.repeat(64),
      transactionId: null,
      outcome: null,
      receivedAt: at,
      processedAt: null,
    };
    await rejects(
      () => f.transaction((em) => em.insert(InboxSchema, message)),
      /INBOX_INCOMPLETE/,
    );
    await f.transaction(async (em) => {
      await em.insert(InboxSchema, message);
      await em.nativeUpdate(
        InboxSchema,
        { consumerName: message.consumerName, messageId: message.messageId },
        { outcome: 'CONFLICT', processedAt: at },
      );
    });
    await rejects(
      () =>
        f.transaction((em) =>
          sql(
            em,
            'update inbox_messages set payload_hash = ? where message_id = ?',
            ['b'.repeat(64), message.messageId],
          ),
        ),
      /INBOX_ALREADY_FINALIZED/,
    );
    await rejects(
      () =>
        f.transaction((em) =>
          em.insert(InboxSchema, {
            ...message,
            outcome: 'CONFLICT',
            processedAt: at,
          }),
        ),
      /duplicate key/,
    );
  });
  test('outbox content is immutable while lease/publication metadata can change', async () => {
    const w = await f.open();
    const row = await f.orm.em
      .fork()
      .findOneOrFail(OutboxSchema, { aggregateId: w.id });
    await rejects(
      () =>
        f.transaction((em) =>
          sql(em, "update outbox_messages set payload = '{}' where id = ?", [
            row.id,
          ]),
        ),
      /OUTBOX_EVENT_IMMUTABLE/,
    );
    await f.transaction((em) =>
      em.nativeUpdate(OutboxSchema, row.id, {
        attempts: 1,
        claimToken: randomUUID(),
        claimedUntil: new Date(at.getTime() + 30000),
      }),
    );
    await f.transaction((em) =>
      em.nativeUpdate(OutboxSchema, row.id, {
        publishedAt: at,
        claimToken: null,
        claimedUntil: null,
      }),
    );
    await rejects(
      () =>
        f.transaction((em) =>
          em.nativeUpdate(OutboxSchema, row.id, { publishedAt: null }),
        ),
      /INVALID_OUTBOX_TRANSITION/,
    );
  });
  test('pending reference and rejected currency mismatch persist without ledger changes', async () => {
    const w = await f.open();
    await f.transaction(async (em) => {
      const tx = WagerTransaction.create({
        id: randomUUID(),
        walletId: w.id,
        playerId: w.playerId,
        providerId: 'provider',
        externalTransactionId: randomUUID(),
        idempotencyKey: randomUUID(),
        payloadHash: 'a'.repeat(64),
        kind: Kind.Refund,
        roundId: 'round',
        gameId: 'game',
        money: amount('1'),
        referenceExternalTransactionId: 'missing',
        createdAt: at,
      });
      tx.markPendingReference();
      await em.insert(
        WagerSchema,
        wagerToRecord(tx, {
          ...metadata,
          nextReferenceAttemptAt: at,
          referenceExpiresAt: new Date(at.getTime() + 900000),
        }),
      );
      await event(em, tx, 'WagerTransactionPendingReference');
    });
    await f.transaction(async (em) => {
      const tx = WagerTransaction.create({
        id: randomUUID(),
        walletId: w.id,
        playerId: w.playerId,
        providerId: 'provider',
        externalTransactionId: randomUUID(),
        idempotencyKey: randomUUID(),
        payloadHash: 'a'.repeat(64),
        kind: Kind.Bet,
        roundId: 'round',
        gameId: 'game',
        money: amount('1', 'USD'),
        createdAt: at,
      });
      tx.reject(
        TransactionFailureCode.CurrencyMismatch,
        { balance: w.balance, walletVersion: w.version },
        at,
      );
      await em.insert(WagerSchema, wagerToRecord(tx, metadata));
      await event(em, tx, 'WagerTransactionRejected');
    });
    expect(await f.orm.em.fork().count(LedgerSchema, { walletId: w.id })).toBe(
      1,
    );
  });
});
