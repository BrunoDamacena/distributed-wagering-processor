import {
  WagerTransactionKind,
  WagerTransactionStatus,
  LedgerDirection,
} from '../src/wagering/domain/wager-types.js';
import 'reflect-metadata';
import { beforeAll, afterAll, describe, expect, test } from 'bun:test';
import { Test } from '@nestjs/testing';
import { ConfigModule } from '@nestjs/config';
import type { INestApplication } from '@nestjs/common';
import { MikroORM } from '@mikro-orm/postgresql';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { AuthModule } from '../src/auth/auth.module.js';
import { WalletsController } from '../src/wallets/http/wallets.controller.js';
import { CreateWalletService } from '../src/wallets/application/create-wallet.service.js';
import { RequestLoggingMiddleware } from '../src/observability/request-logging.middleware.js';
import { createFinancialFixture, sql } from './financial-fixture.js';
import {
  WalletSchema,
  WagerSchema,
  LedgerSchema,
  OutboxSchema,
} from '../src/database/persistence/records.js';
import { createOrmOptions } from '../src/database/orm-options.js';

async function httpApplication(orm: MikroORM): Promise<INestApplication> {
  const module = await Test.createTestingModule({
    imports: [
      ConfigModule.forRoot({
        isGlobal: true,
        ignoreEnvFile: true,
        load: [() => ({ AUTH_TOKEN: 'test-token' })],
      }),
      AuthModule,
    ],
    controllers: [WalletsController],
    providers: [CreateWalletService, { provide: MikroORM, useValue: orm }],
  }).compile();
  const app = module.createNestApplication({ logger: false });
  const logging = new RequestLoggingMiddleware();
  app.use(logging.use.bind(logging));
  await app.init();
  return app;
}
const body = (value = '1000.00', playerId: string = randomUUID()) => ({
  playerId,
  initialBalance: { amount: value, currency: 'BRL' },
});

describe('POST /wallets with real PostgreSQL', () => {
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
  const post = (payload: unknown) =>
    request(app.getHttpServer())
      .post('/wallets')
      .set('Authorization', 'Bearer test-token')
      .send(payload as object);

  test('requires authentication before accepting financial input', async () => {
    const input = body();
    await request(app.getHttpServer()).post('/wallets').send(input).expect(401);
    expect(
      await fixture.orm.em
        .fork()
        .count(WalletSchema, { playerId: input.playerId }),
    ).toBe(0);
  });
  test('positive opening creates wallet, internal transaction, ledger and two durable events', async () => {
    const input = body();
    const response = await post(input)
      .set('X-Correlation-Id', 'wallet-opening-test')
      .expect(201);
    expect(response.body).toEqual({
      id: expect.any(String),
      playerId: input.playerId,
      balance: { amount: '1000.00', currency: 'BRL' },
      version: 1,
    });
    expect(response.headers['x-correlation-id']).toBe('wallet-opening-test');
    const em = fixture.orm.em.fork();
    const wallet = await em.findOneOrFail(WalletSchema, response.body.id);
    expect(wallet.balance).toBe('1000.00');
    const transaction = await em.findOneOrFail(WagerSchema, {
      walletId: wallet.id,
    });
    expect(transaction.kind).toBe(WagerTransactionKind.Opening);
    expect(transaction.status).toBe(WagerTransactionStatus.Processed);
    expect(transaction.providerId).toBe('__internal__');
    expect(transaction.correlationId).toBe('wallet-opening-test');
    expect(transaction.resultBalance).toBe('1000.00');
    expect(transaction.resultWalletVersion).toBe(1);
    const ledger = await em.findOneOrFail(LedgerSchema, {
      walletId: wallet.id,
    });
    expect(ledger.balanceBefore).toBe('0.00');
    expect(ledger.balanceAfter).toBe('1000.00');
    expect(ledger.direction).toBe(LedgerDirection.Credit);
    expect(ledger.walletVersion).toBe(1);
    expect(ledger.transactionId).toBe(transaction.id);
    const events = await em.find(OutboxSchema, { aggregateId: wallet.id });
    expect(events).toHaveLength(2);
    expect(events.map((event) => event.eventType).sort()).toEqual([
      'WagerTransactionProcessed',
      'WalletBalanceChanged',
    ]);
    for (const event of events) {
      expect(event.publishedAt).toBeNull();
      expect(event.payload.eventId).toBe(event.id);
      expect(event.payload.correlationId).toBe('wallet-opening-test');
    }
  });
  test('zero opening creates only a version-one wallet', async () => {
    const response = await post(body('0')).expect(201);
    expect(response.body.balance.amount).toBe('0.00');
    const em = fixture.orm.em.fork();
    expect(await em.count(WagerSchema, { walletId: response.body.id })).toBe(0);
    expect(await em.count(LedgerSchema, { walletId: response.body.id })).toBe(
      0,
    );
    expect(
      await em.count(OutboxSchema, { aggregateId: response.body.id }),
    ).toBe(0);
    expect(
      (await em.findOneOrFail(WalletSchema, response.body.id)).version,
    ).toBe(1);
  });
  test('normalizes UUID case and decimal spelling without losing cents', async () => {
    const playerId = randomUUID();
    const response = await post(
      body('9007199254740992.01', playerId.toUpperCase()),
    ).expect(201);
    expect(response.body.playerId).toBe(playerId);
    expect(response.body.balance.amount).toBe('9007199254740992.01');
    const small = await post(body('1.2')).expect(201);
    expect(small.body.balance.amount).toBe('1.20');
  });
  test('duplicate player/currency returns a stable 409 without extra financial rows', async () => {
    const input = body();
    const created = await post(input).expect(201);
    const duplicate = await post({
      ...input,
      initialBalance: { amount: '2000.00', currency: 'BRL' },
    }).expect(409);
    expect(duplicate.body.code).toBe('WALLET_ALREADY_EXISTS');
    const em = fixture.orm.em.fork();
    expect(await em.count(WalletSchema, { playerId: input.playerId })).toBe(1);
    expect(await em.count(LedgerSchema, { walletId: created.body.id })).toBe(1);
    expect(await em.count(OutboxSchema, { aggregateId: created.body.id })).toBe(
      2,
    );
    expect(
      (await em.findOneOrFail(WalletSchema, created.body.id)).balance,
    ).toBe('1000.00');
  });
  test('parallel duplicate creation commits exactly one complete opening', async () => {
    const input = body();
    const results = await Promise.all([post(input), post(input)]);
    expect(
      results.map((result) => result.status).sort((a, b) => a - b),
    ).toEqual([201, 409]);
    const wallet = await fixture.orm.em
      .fork()
      .findOneOrFail(WalletSchema, { playerId: input.playerId });
    expect(
      await fixture.orm.em.fork().count(WagerSchema, { walletId: wallet.id }),
    ).toBe(1);
    expect(
      await fixture.orm.em.fork().count(LedgerSchema, { walletId: wallet.id }),
    ).toBe(1);
    expect(
      await fixture.orm.em
        .fork()
        .count(OutboxSchema, { aggregateId: wallet.id }),
    ).toBe(2);
  });
  test('invalid contracts return 400 and never create a wallet', async () => {
    const playerId = randomUUID();
    const invalid = [
      null,
      {},
      {
        playerId: 'not-a-uuid',
        initialBalance: { amount: '1', currency: 'BRL' },
      },
      { ...body('1', playerId), id: randomUUID() },
      {
        ...body('1', playerId),
        initialBalance: { amount: '1', currency: 'BRL', extra: true },
      },
      ...[
        '-1.00',
        'NaN',
        'Infinity',
        '1e2',
        '1.001',
        '1.000',
        '1000000000000000000.00',
        '1.00\n',
        '',
      ].map((value) => body(value, playerId)),
      { playerId, initialBalance: { amount: 1, currency: 'BRL' } },
      { playerId, initialBalance: { amount: '1', currency: 'USD' } },
    ];
    for (const payload of invalid) await post(payload).expect(400);
    expect(await fixture.orm.em.fork().count(WalletSchema, { playerId })).toBe(
      0,
    );
  });
  test('failure while writing the second event rolls back every financial row', async () => {
    await fixture.transaction(async (em) => {
      await sql(
        em,
        `create function force_opening_failure() returns trigger language plpgsql as $$
        begin
          if new.event_type = 'WalletBalanceChanged' and new.payload->>'correlationId' = 'force-failure' then
            raise exception 'FORCED_SQL_DETAILS_MUST_NOT_LEAK' using errcode = '23514';
          end if;
          return new;
        end $$`,
      );
      await sql(
        em,
        `create trigger force_opening_failure before insert on outbox_messages for each row execute function force_opening_failure()`,
      );
    });
    const em = fixture.orm.em.fork();
    const before = await Promise.all([
      em.count(WalletSchema, {}),
      em.count(WagerSchema, {}),
      em.count(LedgerSchema, {}),
      em.count(OutboxSchema, {}),
    ]);
    const input = body();
    const response = await post(input)
      .set('X-Correlation-Id', 'force-failure')
      .expect(500);
    expect(response.body.code).toBe('FINANCIAL_PERSISTENCE_FAILURE');
    expect(JSON.stringify(response.body)).not.toContain('FORCED_SQL_DETAILS');
    const fresh = fixture.orm.em.fork();
    const after = await Promise.all([
      fresh.count(WalletSchema, {}),
      fresh.count(WagerSchema, {}),
      fresh.count(LedgerSchema, {}),
      fresh.count(OutboxSchema, {}),
    ]);
    expect(after).toEqual(before);
    expect(await fresh.count(WalletSchema, { playerId: input.playerId })).toBe(
      0,
    );
  });
});

test('unavailable real database returns 503 without exposing connection details', async () => {
  const orm = await MikroORM.init({
    ...createOrmOptions('postgresql://private:secret@127.0.0.1:1/unavailable'),
    logger: () => undefined,
  });
  const app = await httpApplication(orm);
  try {
    const response = await request(app.getHttpServer())
      .post('/wallets')
      .set('Authorization', 'Bearer test-token')
      .send(body())
      .expect(503);
    expect(response.body.code).toBe('INFRASTRUCTURE_UNAVAILABLE');
    expect(JSON.stringify(response.body)).not.toContain('secret');
  } finally {
    await app.close();
    await orm.close(true);
  }
});
