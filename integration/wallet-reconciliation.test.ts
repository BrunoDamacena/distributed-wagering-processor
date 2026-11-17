import 'reflect-metadata';
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { Logger, type INestApplication } from '@nestjs/common';
import { MikroORM } from '@mikro-orm/postgresql';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { createFinancialFixture, sql } from './financial-fixture.js';
import { httpApplication } from './wallet-http-fixture.js';
import { WagerTransactionKind as Kind } from '../src/wagering/domain/wager-types.js';
import { ProcessWagerService } from '../src/wagering/application/process-wager.service.js';
import { MikroOrmWagerStore } from '../src/wagering/infrastructure/mikro-orm-wager.store.js';
import { TransactionFailureCode } from '../src/shared/domain/transaction-failure-code.js';
import { createOrmOptions } from '../src/database/orm-options.js';

describe('wallet reconciliation over HTTP and PostgreSQL', () => {
  let fixture: Awaited<ReturnType<typeof createFinancialFixture>>;
  let app: INestApplication;
  beforeAll(async () => {
    fixture = await createFinancialFixture();
    app = await httpApplication(fixture.orm);
  }, 15000);
  afterAll(async () => {
    await app?.close();
    await fixture?.close();
  });
  const reconcile = (id: string) =>
    request(app.getHttpServer())
      .post(`/wallets/${id}/reconciliation`)
      .set('Authorization', 'Bearer test-token');

  test('requires authentication, validates UUIDs and returns 404 for absent wallets', async () => {
    await request(app.getHttpServer())
      .post(`/wallets/${randomUUID()}/reconciliation`)
      .expect(401);
    await reconcile('invalid').expect(400);
    const absent = await reconcile(randomUUID()).expect(404);
    expect(absent.body.code).toBe('WALLET_NOT_FOUND');
  });
  const metrics = async () => {
    const response = await request(app.getHttpServer())
      .get('/metrics')
      .set('Authorization', 'Bearer test-token')
      .expect(200);
    expect(response.headers['content-type']).toContain('text/plain');
    return Object.fromEntries(
      response.text
        .trim()
        .split('\n')
        .filter((line) => !line.startsWith('#'))
        .map((line) => {
          const [name, value] = line.split(' ');
          return [name!, BigInt(value!)];
        }),
    );
  };
  test('exposes protected Prometheus counters initialized to zero', async () => {
    await request(app.getHttpServer()).get('/metrics').expect(401);
    const values = await metrics();
    expect(values.wallet_reconciliation_checks_total).toBe(0n);
    expect(values.wallet_reconciliation_discrepancies_total).toBe(0n);
  });
  test('zero and positive openings reconcile, including exact cents beyond JS safe integers', async () => {
    for (const amount of ['0.00', '100.00', '9007199254740992.01']) {
      const wallet = await fixture.open(amount);
      const response = await reconcile(wallet.id).expect(200);
      expect(response.body).toMatchObject({
        walletId: wallet.id,
        walletVersion: 1,
        consistent: true,
        storedBalance: { amount, currency: 'BRL' },
        calculatedBalance: { amount, currency: 'BRL' },
        difference: { amount: '0.00', currency: 'BRL' },
        checkedEntries: amount === '0.00' ? 0 : 1,
      });
      expect(Number.isFinite(Date.parse(response.body.checkedAt))).toBe(true);
    }
  });
  test('reconstructs signed monetary movements and excludes LOSS and rejected operations', async () => {
    const wallet = await fixture.open();
    const bet = await fixture.apply(wallet.id, Kind.Bet, '25');
    await fixture.apply(wallet.id, Kind.Win, '10.25');
    await fixture.apply(wallet.id, Kind.Loss, '0');
    await fixture.apply(
      wallet.id,
      Kind.Bet,
      '1000',
      undefined,
      TransactionFailureCode.InsufficientFunds,
    );
    await fixture.apply(wallet.id, Kind.Refund, '25', bet);
    const response = await reconcile(wallet.id).expect(200);
    expect(response.body).toMatchObject({
      consistent: true,
      walletVersion: 4,
      checkedEntries: 4,
      calculatedBalance: { amount: '110.25', currency: 'BRL' },
      difference: { amount: '0.00', currency: 'BRL' },
    });
  });
  test('reads committed state without waiting for an uncommitted financial write', async () => {
    const wallet = await fixture.open();
    const store = new MikroOrmWagerStore(fixture.orm);
    let notify!: () => void;
    let release!: () => void;
    const persisted = new Promise<void>((resolve) => {
      notify = resolve;
    });
    const finish = new Promise<void>((resolve) => {
      release = resolve;
    });
    const processor = new ProcessWagerService({
      findById: (id) => store.findById(id),
      findByExternal: (provider, id) => store.findByExternal(provider, id),
      withLockedWallet: (id, work) =>
        store.withLockedWallet(id, (session) =>
          work({
            ...session,
            persistOutcome: async (input) => {
              await session.persistOutcome(input);
              notify();
              await finish;
            },
          }),
        ),
    });
    const processing = processor.execute(
      {
        providerId: 'provider',
        externalTransactionId: randomUUID(),
        idempotencyKey: randomUUID(),
        walletId: wallet.id,
        playerId: wallet.playerId,
        roundId: 'round',
        gameId: 'game',
        kind: Kind.Bet,
        money: { amount: '25', currency: 'BRL' },
      },
      { correlationId: 'snapshot-write' },
    );
    await persisted;
    try {
      const before = await reconcile(wallet.id).timeout(2000).expect(200);
      expect(before.body).toMatchObject({
        consistent: true,
        walletVersion: 1,
        checkedEntries: 1,
        calculatedBalance: { amount: '100.00' },
      });
    } finally {
      release();
      await processing;
    }
    const after = await reconcile(wallet.id).expect(200);
    expect(after.body).toMatchObject({
      consistent: true,
      walletVersion: 2,
      checkedEntries: 2,
      calculatedBalance: { amount: '75.00' },
    });
  });
  test('reports positive/negative discrepancies, emits measurements and never repairs balances', async () => {
    const wallet = await fixture.open();
    const countersBefore = await metrics();
    const errorLog = spyOn(Logger.prototype, 'error').mockImplementation(
      () => undefined,
    );
    try {
      for (const [balance, difference] of [
        ['99.00', '-1.00'],
        ['101.00', '1.00'],
      ]) {
        // Privileged corruption simulation ONLY in this disposable schema. Normal writes are trigger-protected.
        await fixture.transaction(async (em) => {
          await sql(em, 'alter table wallets disable trigger user');
          await sql(em, 'update wallets set balance = ? where id = ?', [
            balance,
            wallet.id,
          ]);
          await sql(em, 'alter table wallets enable trigger user');
        });
        const response = await reconcile(wallet.id)
          .set('X-Correlation-Id', 'reconcile-discrepancy')
          .expect(200);
        expect(response.body).toMatchObject({
          consistent: false,
          storedBalance: { amount: balance },
          calculatedBalance: { amount: '100.00' },
          difference: { amount: difference },
        });
        const again = await reconcile(wallet.id).expect(200);
        expect(again.body.storedBalance.amount).toBe(balance);
      }
      const countersAfter = await metrics();
      expect(
        countersAfter.wallet_reconciliation_checks_total! -
          countersBefore.wallet_reconciliation_checks_total!,
      ).toBe(4n);
      expect(
        countersAfter.wallet_reconciliation_discrepancies_total! -
          countersBefore.wallet_reconciliation_discrepancies_total!,
      ).toBe(4n);
      expect(errorLog).toHaveBeenCalledWith(
        expect.objectContaining({
          event: 'wallet.reconciliation.completed',
          walletId: wallet.id,
          correlationId: 'reconcile-discrepancy',
          consistent: false,
          metrics: {
            wallet_reconciliation_checks_total: 1,
            wallet_reconciliation_discrepancies_total: 1,
          },
        }),
      );
    } finally {
      errorLog.mockRestore();
    }
  });
  test('reports corrupted aggregate totals beyond the Money range without rounding or failing', async () => {
    const wallet = await fixture.open();
    await fixture.apply(wallet.id, Kind.Win, '1');
    await fixture.transaction(async (em) => {
      await sql(em, 'alter table wallet_ledger_entries disable trigger user');
      await sql(
        em,
        `update wallet_ledger_entries set amount = '999999999999999999.99', balance_before = 0, balance_after = '999999999999999999.99' where wallet_id = ?`,
        [wallet.id],
      );
      await sql(em, 'alter table wallet_ledger_entries enable trigger user');
    });
    const response = await reconcile(wallet.id).expect(200);
    expect(response.body).toMatchObject({
      consistent: false,
      calculatedBalance: { amount: '1999999999999999999.98' },
      difference: { amount: '-1999999999999999898.98' },
    });
  });
  test('unexpected database failures return sanitized 500 errors', async () => {
    await fixture.transaction(async (em) => {
      await sql(
        em,
        'alter table wallet_ledger_entries rename to private_ledger_details',
      );
    });
    try {
      const response = await reconcile(randomUUID()).expect(500);
      expect(response.body.code).toBe('FINANCIAL_PERSISTENCE_FAILURE');
      expect(JSON.stringify(response.body)).not.toContain(
        'private_ledger_details',
      );
      expect(JSON.stringify(response.body)).not.toContain('relation');
    } finally {
      await fixture.transaction(async (em) => {
        await sql(
          em,
          'alter table private_ledger_details rename to wallet_ledger_entries',
        );
      });
    }
  });
});

test('reconciliation maps real connection failure to sanitized 503', async () => {
  const orm = await MikroORM.init({
    ...createOrmOptions('postgresql://private:secret@127.0.0.1:1/unavailable'),
    logger: () => undefined,
  });
  const app = await httpApplication(orm);
  try {
    const response = await request(app.getHttpServer())
      .post(`/wallets/${randomUUID()}/reconciliation`)
      .set('Authorization', 'Bearer test-token')
      .expect(503);
    expect(response.body.code).toBe('INFRASTRUCTURE_UNAVAILABLE');
    expect(JSON.stringify(response.body)).not.toContain('secret');
  } finally {
    await app.close();
    await orm.close(true);
  }
});
