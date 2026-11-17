import 'reflect-metadata';
import { beforeAll, afterAll, describe, expect, test } from 'bun:test';
import type { INestApplication } from '@nestjs/common';
import { MikroORM } from '@mikro-orm/postgresql';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import request from 'supertest';
import { createFinancialFixture, sql } from './financial-fixture.js';
import { wagerHttpApplication } from './wager-http-fixture.js';
import {
  WalletSchema,
  WagerSchema,
  LedgerSchema,
  OutboxSchema,
} from '../src/database/persistence/records.js';
import { createOrmOptions } from '../src/database/orm-options.js';
import { ProcessWagerService } from '../src/wagering/application/process-wager.service.js';
import { MikroOrmWagerStore } from '../src/wagering/infrastructure/mikro-orm-wager.store.js';
import { WagerApplicationErrorCode } from '../src/wagering/application/wager-application-error.js';
import { Wallet } from '../src/wallets/domain/wallet.js';
import { walletToRecord } from '../src/database/persistence/domain-mappers.js';
import { Money } from '../src/shared/domain/money.js';
import { LedgerDirection } from '../src/wagering/domain/wager-types.js';

interface TestWallet {
  id: string;
  playerId: string;
}
const command = (wallet: TestWallet, extra: Record<string, unknown> = {}) => ({
  providerId: 'provider-a',
  externalTransactionId: randomUUID(),
  playerId: wallet.playerId,
  walletId: wallet.id,
  roundId: 'round-1',
  gameId: 'game-1',
  kind: 'BET',
  money: { amount: '25.00', currency: 'BRL' },
  ...extra,
});

describe('shared wager processing over HTTP and real PostgreSQL', () => {
  let fixture: Awaited<ReturnType<typeof createFinancialFixture>>;
  let app: INestApplication;
  beforeAll(async () => {
    fixture = await createFinancialFixture();
    app = await wagerHttpApplication(fixture.orm);
  }, 15000);
  afterAll(async () => {
    await app?.close();
    await fixture?.close();
  });
  const post = (body: object, key: string = randomUUID()) =>
    request(app.getHttpServer())
      .post('/wagering/transactions')
      .set('Authorization', 'Bearer test-token')
      .set('Idempotency-Key', key)
      .send(body);
  const get = (path: string) =>
    request(app.getHttpServer())
      .get(path)
      .set('Authorization', 'Bearer test-token');
  const reconcile = async (id: string) => {
    const wallet = await fixture.orm.em.fork().findOneOrFail(WalletSchema, id);
    const [sum] = await fixture.orm.em
      .getConnection()
      .execute<{ balance: string }[]>(
        `select coalesce(sum(case direction when 'CREDIT' then amount else -amount end),0)::text as balance from "${fixture.schema}".wallet_ledger_entries where wallet_id = ?`,
        [id],
      );
    expect(
      Money.from({
        amount: sum!.balance,
        currency: wallet.currency,
      }).toString(),
    ).toBe(wallet.balance);
  };
  test('requires authentication and a nonempty idempotency header', async () => {
    const wallet = await fixture.open();
    const body = command(wallet);
    await request(app.getHttpServer())
      .post('/wagering/transactions')
      .send(body)
      .expect(401);
    await request(app.getHttpServer())
      .post('/wagering/transactions')
      .set('Authorization', 'Bearer test-token')
      .send(body)
      .expect(400);
    await post(body, '   ').expect(400);
    expect(
      await fixture.orm.em.fork().count(WagerSchema, { walletId: wallet.id }),
    ).toBe(1);
  });
  test('processes BET and returns a durable original result through both lookups', async () => {
    const wallet = await fixture.open();
    const body = command(wallet);
    const key = randomUUID();
    const result = await post(body, key)
      .set('X-Correlation-Id', 'process-bet')
      .expect(200);
    expect(result.body).toMatchObject({
      status: 'PROCESSED',
      balance: { amount: '75.00', currency: 'BRL' },
      walletVersion: 2,
      idempotentReplay: false,
    });
    const byId = await get(
      `/wagering/transactions/${result.body.transactionId}`,
    ).expect(200);
    const byExternal = await get(
      `/providers/provider-a/wagering/transactions/${body.externalTransactionId}`,
    ).expect(200);
    expect(byId.body.transactionId).toBe(byExternal.body.transactionId);
    expect(byId.body.money).toEqual({ amount: '25.00', currency: 'BRL' });
    expect(byId.body.balance.amount).toBe('75.00');
    const events = await fixture.orm.em
      .fork()
      .find(OutboxSchema, { transactionId: result.body.transactionId });
    expect(events).toHaveLength(2);
    expect(
      events.every(
        (event) =>
          event.publishedAt === null &&
          event.payload.correlationId === 'process-bet',
      ),
    ).toBe(true);
    await reconcile(wallet.id);
  });
  test('replay normalizes money/UUIDs and returns historical balance after later changes', async () => {
    const wallet = await fixture.open();
    const body = command(wallet);
    const key = randomUUID();
    const first = await post(body, key).expect(200);
    await post(
      command(wallet, {
        kind: 'WIN',
        money: { amount: '50', currency: 'BRL' },
      }),
    ).expect(200);
    const replay = await post(
      {
        ...body,
        walletId: wallet.id.toUpperCase(),
        playerId: wallet.playerId.toUpperCase(),
        money: { amount: '25', currency: 'BRL' },
      },
      key,
    ).expect(200);
    expect(replay.body).toEqual({ ...first.body, idempotentReplay: true });
    expect(
      (await fixture.orm.em.fork().findOneOrFail(WalletSchema, wallet.id))
        .balance,
    ).toBe('125.00');
    await reconcile(wallet.id);
  });
  test('rejects conflicting keys, changed payloads and reused external IDs without new effects', async () => {
    const wallet = await fixture.open();
    const body = command(wallet);
    const key = randomUUID();
    await post(body, key).expect(200);
    for (const [input, header] of [
      [{ ...body, money: { amount: '1', currency: 'BRL' } }, key],
      [body, randomUUID()],
    ] as const) {
      const response = await post(input, header).expect(409);
      expect(response.body.code).toBe('IDEMPOTENCY_CONFLICT');
    }
    const another = await fixture.open();
    await post(command(another), key).expect(409);
    expect(
      (await fixture.orm.em.fork().findOneOrFail(WalletSchema, wallet.id))
        .balance,
    ).toBe('75.00');
    expect(
      (await fixture.orm.em.fork().findOneOrFail(WalletSchema, another.id))
        .balance,
    ).toBe('100.00');
    await reconcile(wallet.id);
    await reconcile(another.id);
  });
  test('global idempotency reservation resolves a race across different wallet locks', async () => {
    const wallets = await Promise.all([fixture.open(), fixture.open()]);
    const store = new MikroOrmWagerStore(fixture.orm);
    let arrived = 0;
    let release!: () => void;
    const ready = new Promise<void>((resolve) => {
      release = resolve;
    });
    const processor = new ProcessWagerService({
      findById: (id) => store.findById(id),
      findByExternal: (provider, id) => store.findByExternal(provider, id),
      withLockedWallet: (id, work) =>
        store.withLockedWallet(id, (session) =>
          work({
            ...session,
            reserve: async (...args) => {
              if (++arrived === 2) release();
              await ready;
              return session.reserve(...args);
            },
          }),
        ),
    });
    const idempotencyKey = randomUUID();
    const results = await Promise.allSettled(
      wallets.map((wallet) =>
        processor.execute(
          { ...command(wallet), idempotencyKey },
          { correlationId: 'cross-wallet-race' },
        ),
      ),
    );
    expect(
      results.filter((result) => result.status === 'fulfilled'),
    ).toHaveLength(1);
    const failure = results.find((result) => result.status === 'rejected');
    expect(failure?.status === 'rejected' && failure.reason.code).toBe(
      WagerApplicationErrorCode.IdempotencyConflict,
    );
    expect(
      await fixture.orm.em.fork().count(WagerSchema, { idempotencyKey }),
    ).toBe(1);
    for (const wallet of wallets) await reconcile(wallet.id);
  });
  test('locking one wallet does not block another wallet from processing', async () => {
    const [locked, independent] = await Promise.all([
      fixture.open(),
      fixture.open(),
    ]);
    await fixture.transaction(async (em) => {
      await sql(em, 'select id from wallets where id = ? for update', [
        locked!.id,
      ]);
      await post(command(independent!)).expect(200);
    });
    await reconcile(independent!.id);
  });
  test('currency mismatch preserves the wallet currency in its rejected result and replay', async () => {
    const wallet = Wallet.open({
      id: randomUUID(),
      playerId: randomUUID(),
      initialBalance: Money.from({ amount: '0', currency: 'USD' }),
      at: new Date(),
    });
    await fixture.transaction(async (em) => {
      await em.insert(WalletSchema, walletToRecord(wallet));
    });
    const body = command(wallet);
    const key = randomUUID();
    const result = await post(body, key).expect(422);
    expect(result.body.failureCode).toBe('CURRENCY_MISMATCH');
    expect(result.body.balance).toEqual({ amount: '0.00', currency: 'USD' });
    const replay = await post(body, key).expect(422);
    expect(replay.body).toEqual({ ...result.body, idempotentReplay: true });
    await reconcile(wallet.id);
  });
  test('50 parallel deliveries with retryable backpressure debit once and replay the original result', async () => {
    const wallet = await fixture.open();
    const body = command(wallet);
    const key = randomUUID();
    const results = await Promise.all(
      Array.from({ length: 50 }, async () => {
        let result = await post(body, key);
        for (let retry = 0; result.status === 503 && retry < 3; retry++)
          result = await post(body, key);
        return result;
      }),
    );
    expect(
      results
        .filter((result) => result.status !== 200)
        .map((result) => ({ status: result.status, body: result.body })),
    ).toEqual([]);
    expect(
      new Set(results.map((result) => result.body.transactionId)).size,
    ).toBe(1);
    expect(
      results.filter((result) => !result.body.idempotentReplay),
    ).toHaveLength(1);
    expect(
      await fixture.orm.em.fork().count(LedgerSchema, {
        walletId: wallet.id,
        direction: LedgerDirection.Debit,
      }),
    ).toBe(1);
    await reconcile(wallet.id);
  }, 20000);
  test('pool saturation returns retryable 503 and the same key succeeds after capacity recovers', async () => {
    const wallet = await fixture.open();
    const body = command(wallet);
    const key = randomUUID();
    let held = 0;
    let allHeld!: () => void;
    let release!: () => void;
    const ready = new Promise<void>((resolve) => {
      allHeld = resolve;
    });
    const capacity = new Promise<void>((resolve) => {
      release = resolve;
    });
    const holders = Array.from(
      { length: fixture.orm.config.get('pool').max! },
      () =>
        fixture.transaction(async () => {
          if (++held === fixture.orm.config.get('pool').max) allHeld();
          await capacity;
        }),
    );
    await ready;
    try {
      const response = await post(body, key).expect(503);
      expect(response.body.code).toBe('INFRASTRUCTURE_UNAVAILABLE');
    } finally {
      release();
      await Promise.all(holders);
    }
    expect(
      await fixture.orm.em.fork().count(WagerSchema, { idempotencyKey: key }),
    ).toBe(0);
    await post(body, key).expect(200);
    const replay = await post(body, key).expect(200);
    expect(replay.body.idempotentReplay).toBe(true);
    await reconcile(wallet.id);
  }, 10000);
  test('two 80.00 bets competing for 100.00 yield one debit and a persistent rejection', async () => {
    const wallet = await fixture.open();
    const requests = [
      command(wallet, { money: { amount: '80', currency: 'BRL' } }),
      command(wallet, { money: { amount: '80', currency: 'BRL' } }),
    ];
    const keys = [randomUUID(), randomUUID()];
    const results = await Promise.all(
      requests.map((body, index) => post(body, keys[index])),
    );
    expect(
      results.map((result) => result.status).sort((a, b) => a - b),
    ).toEqual([200, 422]);
    const rejectedIndex = results.findIndex((result) => result.status === 422);
    expect(results[rejectedIndex]!.body.failureCode).toBe('INSUFFICIENT_FUNDS');
    const replay = await post(
      requests[rejectedIndex]!,
      keys[rejectedIndex],
    ).expect(422);
    expect(replay.body.idempotentReplay).toBe(true);
    expect(
      (await fixture.orm.em.fork().findOneOrFail(WalletSchema, wallet.id))
        .balance,
    ).toBe('20.00');
    expect(
      await fixture.orm.em.fork().count(LedgerSchema, {
        walletId: wallet.id,
        direction: LedgerDirection.Debit,
      }),
    ).toBe(1);
    await reconcile(wallet.id);
  });
  test('WIN and LOSS produce the required balance effects and events', async () => {
    const wallet = await fixture.open('0');
    const win = await post(
      command(wallet, {
        kind: 'WIN',
        money: { amount: '10.25', currency: 'BRL' },
      }),
    ).expect(200);
    const loss = await post(
      command(wallet, {
        kind: 'LOSS',
        money: { amount: '0', currency: 'BRL' },
      }),
    ).expect(200);
    expect(loss.body.balance).toEqual(win.body.balance);
    expect(loss.body.walletVersion).toBe(win.body.walletVersion);
    expect(
      await fixture.orm.em.fork().count(LedgerSchema, { walletId: wallet.id }),
    ).toBe(1);
    const events = await fixture.orm.em
      .fork()
      .find(OutboxSchema, { transactionId: loss.body.transactionId });
    expect(events.map((event) => event.eventType)).toEqual([
      'WagerTransactionProcessed',
    ]);
    await reconcile(wallet.id);
  });
  test('REFUND and ROLLBACK each reverse a BET once; reversal of REFUND does not reopen its slot', async () => {
    const wallet = await fixture.open();
    const bet = command(wallet);
    await post(bet).expect(200);
    const refund = command(wallet, {
      kind: 'REFUND',
      referenceExternalTransactionId: bet.externalTransactionId,
    });
    await post(refund).expect(200);
    await post(
      command(wallet, {
        kind: 'ROLLBACK',
        referenceExternalTransactionId: bet.externalTransactionId,
      }),
    ).expect(200);
    expect(
      (await fixture.orm.em.fork().findOneOrFail(WalletSchema, wallet.id))
        .balance,
    ).toBe('125.00');
    const repeat = await post(
      command(wallet, {
        kind: 'REFUND',
        referenceExternalTransactionId: bet.externalTransactionId,
      }),
    ).expect(422);
    expect(repeat.body.failureCode).toBe('REFERENCE_ALREADY_REVERSED');
    await post(
      command(wallet, {
        kind: 'ROLLBACK',
        referenceExternalTransactionId: refund.externalTransactionId,
      }),
    ).expect(200);
    await post(
      command(wallet, {
        kind: 'REFUND',
        referenceExternalTransactionId: bet.externalTransactionId,
      }),
    ).expect(422);
    await reconcile(wallet.id);
  });
  test('pending references persist a schedule/event and replay without advancing retries', async () => {
    const wallet = await fixture.open();
    const body = command(wallet, {
      kind: 'REFUND',
      referenceExternalTransactionId: randomUUID(),
    });
    const key = randomUUID();
    const result = await post(body, key).expect(202);
    expect(result.body.status).toBe('PENDING_REFERENCE');
    expect(result.body.balance).toBeUndefined();
    await post(body, key).expect(202);
    const stored = await fixture.orm.em
      .fork()
      .findOneOrFail(WagerSchema, result.body.transactionId);
    expect(stored.referenceAttempts).toBe(0);
    expect(
      stored.referenceExpiresAt!.getTime() - stored.createdAt.getTime(),
    ).toBe(15 * 60 * 1000);
    expect(stored.nextReferenceAttemptAt!.getTime()).toBeGreaterThan(
      stored.createdAt.getTime(),
    );
    expect(
      await fixture.orm.em
        .fork()
        .count(OutboxSchema, { transactionId: stored.id }),
    ).toBe(1);
    expect(
      await fixture.orm.em.fork().count(LedgerSchema, { walletId: wallet.id }),
    ).toBe(1);
    await reconcile(wallet.id);
  });
  test('reference context, amount, kind and terminal rejection failures remain auditable', async () => {
    const wallet = await fixture.open();
    const bet = command(wallet);
    await post(bet).expect(200);
    const cases = [
      {
        kind: 'REFUND',
        referenceExternalTransactionId: bet.externalTransactionId,
        money: { amount: '1', currency: 'BRL' },
      },
      {
        kind: 'REFUND',
        referenceExternalTransactionId: bet.externalTransactionId,
        roundId: 'different',
      },
    ];
    for (const [index, changes] of cases.entries()) {
      const rejected = await post(command(wallet, changes)).expect(422);
      expect(rejected.body.failureCode).toBe(
        index === 0
          ? 'REFERENCE_AMOUNT_MISMATCH'
          : 'REFERENCE_CONTEXT_MISMATCH',
      );
    }
    const win = command(wallet, { kind: 'WIN' });
    await post(win).expect(200);
    expect(
      (
        await post(
          command(wallet, {
            kind: 'REFUND',
            referenceExternalTransactionId: win.externalTransactionId,
          }),
        ).expect(422)
      ).body.failureCode,
    ).toBe('INVALID_REFERENCE_KIND');
    const unfunded = command(wallet, {
      money: { amount: '1000', currency: 'BRL' },
    });
    await post(unfunded).expect(422);
    expect(
      (
        await post(
          command(wallet, {
            kind: 'REFUND',
            money: { amount: '1000', currency: 'BRL' },
            referenceExternalTransactionId: unfunded.externalTransactionId,
          }),
        ).expect(422)
      ).body.failureCode,
    ).toBe('REFERENCE_NOT_PROCESSED');
    expect(
      (await post(command(wallet, { playerId: randomUUID() })).expect(422)).body
        .failureCode,
    ).toBe('PLAYER_MISMATCH');
    await reconcile(wallet.id);
  });
  test('unfunded rollback debit has a distinct code and no ledger effect', async () => {
    const wallet = await fixture.open('0');
    const win = command(wallet, {
      kind: 'WIN',
      money: { amount: '50', currency: 'BRL' },
    });
    await post(win).expect(200);
    await post(
      command(wallet, { money: { amount: '50', currency: 'BRL' } }),
    ).expect(200);
    const result = await post(
      command(wallet, {
        kind: 'ROLLBACK',
        money: { amount: '50', currency: 'BRL' },
        referenceExternalTransactionId: win.externalTransactionId,
      }),
    ).expect(422);
    expect(result.body.failureCode).toBe('REVERSAL_INSUFFICIENT_FUNDS');
    expect(
      await fixture.orm.em
        .fork()
        .count(LedgerSchema, { transactionId: result.body.transactionId }),
    ).toBe(0);
    await reconcile(wallet.id);
  });
  test('invalid contracts, unknown wallets and missing lookups have distinct admission failures', async () => {
    const wallet = await fixture.open();
    for (const changes of [
      { kind: 'OPENING' },
      { kind: 'BET', money: { amount: '0', currency: 'BRL' } },
      { money: { amount: 25, currency: 'BRL' } },
      { kind: 'REFUND' },
      { referenceExternalTransactionId: 'reference' },
      { providerId: '__internal__' },
      { extra: true },
    ]) {
      await post(command(wallet, changes)).expect(400);
    }
    await post(command({ id: randomUUID(), playerId: randomUUID() })).expect(
      404,
    );
    await get(`/wagering/transactions/${randomUUID()}`).expect(404);
    await get('/wagering/transactions/not-a-uuid').expect(400);
    await get('/providers/provider-a/wagering/transactions/absent').expect(404);
  });
  test('an outbox failure rolls back operation identity, wallet and ledger; retry applies once', async () => {
    await fixture.transaction(async (em) => {
      await sql(
        em,
        `create function fail_wager_event() returns trigger language plpgsql as $$ begin
        if new.payload->>'correlationId' = 'force-wager-failure' then raise exception 'PRIVATE_SQL_DETAILS' using errcode = '23514'; end if; return new; end $$`,
      );
      await sql(
        em,
        'create trigger fail_wager_event before insert on outbox_messages for each row execute function fail_wager_event()',
      );
    });
    const wallet = await fixture.open();
    const body = command(wallet);
    const key = randomUUID();
    const response = await post(body, key)
      .set('X-Correlation-Id', 'force-wager-failure')
      .expect(500);
    expect(JSON.stringify(response.body)).not.toContain('PRIVATE_SQL_DETAILS');
    expect(
      await fixture.orm.em.fork().count(WagerSchema, { idempotencyKey: key }),
    ).toBe(0);
    expect(
      (await fixture.orm.em.fork().findOneOrFail(WalletSchema, wallet.id))
        .balance,
    ).toBe('100.00');
    await post(body, key).expect(200);
    await reconcile(wallet.id);
  });
  test('three separate processes coordinate through PostgreSQL', async () => {
    const wallet = await fixture.open();
    const results = await Promise.all(
      Array.from({ length: 3 }, async () => {
        const child = Bun.spawn(
          [
            process.execPath,
            resolve(import.meta.dirname, 'wager-concurrency-worker.js'),
          ],
          {
            env: { ...process.env, TEST_DB_SCHEMA: fixture.schema },
            stdin: 'pipe',
            stdout: 'pipe',
            stderr: 'pipe',
          },
        );
        await child.stdin.write(
          JSON.stringify({
            ...command(wallet, { money: { amount: '80', currency: 'BRL' } }),
            idempotencyKey: randomUUID(),
          }),
        );
        await child.stdin.end();
        const [stdout, exit, stderr] = await Promise.all([
          new Response(child.stdout).text(),
          child.exited,
          new Response(child.stderr).text(),
        ]);
        expect({ exit, stderr }).toEqual({ exit: 0, stderr: '' });
        return JSON.parse(stdout) as { status: string };
      }),
    );
    expect(
      results.filter((result) => result.status === 'PROCESSED'),
    ).toHaveLength(1);
    expect(
      results.filter((result) => result.status === 'REJECTED'),
    ).toHaveLength(2);
    expect(
      (await fixture.orm.em.fork().findOneOrFail(WalletSchema, wallet.id))
        .balance,
    ).toBe('20.00');
    await reconcile(wallet.id);
  }, 30000);
});

test('wagering maps real database unavailability to a sanitized retryable 503', async () => {
  const orm = await MikroORM.init({
    ...createOrmOptions('postgresql://private:secret@127.0.0.1:1/unavailable'),
    logger: () => undefined,
  });
  const app = await wagerHttpApplication(orm);
  try {
    const body = command({ id: randomUUID(), playerId: randomUUID() });
    const response = await request(app.getHttpServer())
      .post('/wagering/transactions')
      .set('Authorization', 'Bearer test-token')
      .set('Idempotency-Key', randomUUID())
      .send(body)
      .expect(503);
    expect(response.body.code).toBe('INFRASTRUCTURE_UNAVAILABLE');
    expect(JSON.stringify(response.body)).not.toContain('secret');
  } finally {
    await app.close();
    await orm.close(true);
  }
});
