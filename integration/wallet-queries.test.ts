import 'reflect-metadata';
import { beforeAll, afterAll, describe, expect, test } from 'bun:test';
import type { INestApplication } from '@nestjs/common';
import { MikroORM } from '@mikro-orm/postgresql';
import request from 'supertest';
import { randomUUID } from 'node:crypto';
import { createFinancialFixture } from './financial-fixture.js';
import { httpApplication } from './wallet-http-fixture.js';
import { WagerTransactionKind as Kind } from '../src/wagering/domain/wager-types.js';
import { createOrmOptions } from '../src/database/orm-options.js';

describe('wallet query HTTP endpoints with real PostgreSQL', () => {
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
  const get = (path: string) =>
    request(app.getHttpServer())
      .get(path)
      .set('Authorization', 'Bearer test-token');

  test('both queries are protected', async () => {
    const id = randomUUID();
    await request(app.getHttpServer()).get(`/wallets/${id}`).expect(401);
    await request(app.getHttpServer()).get(`/wallets/${id}/ledger`).expect(401);
  });
  test('reads the current balance with exact monetary strings and normalizes UUID case', async () => {
    const wallet = await fixture.open('9007199254740992.01');
    await fixture.apply(wallet.id, Kind.Bet, '0.01');
    const response = await get(`/wallets/${wallet.id.toUpperCase()}`)
      .set('X-Correlation-Id', 'wallet-query')
      .expect(200);
    expect(response.body).toEqual({
      id: wallet.id,
      playerId: wallet.playerId,
      balance: { amount: '9007199254740992.00', currency: 'BRL' },
      version: 2,
    });
    expect(response.headers['x-correlation-id']).toBe('wallet-query');
  });
  test('known empty wallets return an empty ledger, unknown wallets return 404', async () => {
    const wallet = await fixture.open('0');
    const response = await get(`/wallets/${wallet.id}/ledger`).expect(200);
    expect(response.body).toEqual({
      walletId: wallet.id,
      items: [],
      nextCursor: null,
    });
    const unknown = randomUUID();
    for (const suffix of ['', '/ledger']) {
      const missing = await get(`/wallets/${unknown}${suffix}`).expect(404);
      expect(missing.body.code).toBe('WALLET_NOT_FOUND');
    }
  });
  test('paginates by wallet version without duplicates despite identical timestamps and appended rows', async () => {
    const wallet = await fixture.open('100');
    await fixture.apply(wallet.id, Kind.Bet, '10');
    await fixture.apply(wallet.id, Kind.Win, '5');
    await fixture.apply(wallet.id, Kind.Loss, '0');
    const first = await get(`/wallets/${wallet.id}/ledger`)
      .query({ limit: 2 })
      .expect(200);
    expect(
      first.body.items.map(
        (item: { walletVersion: number }) => item.walletVersion,
      ),
    ).toEqual([1, 2]);
    expect(first.body.nextCursor).toEqual(expect.any(String));
    expect(first.body.items[0].money).toEqual({
      amount: '100.00',
      currency: 'BRL',
    });
    expect(first.body.items[1].balanceBefore.amount).toBe('100.00');
    expect(first.body.items[1].balanceAfter.amount).toBe('90.00');
    expect(first.body.items[0].createdAt).toBe(first.body.items[1].createdAt);
    await fixture.apply(wallet.id, Kind.Win, '1');
    const second = await get(`/wallets/${wallet.id}/ledger`)
      .query({ cursor: first.body.nextCursor, limit: 2 })
      .expect(200);
    expect(
      second.body.items.map(
        (item: { walletVersion: number }) => item.walletVersion,
      ),
    ).toEqual([3, 4]);
    expect(second.body.nextCursor).toBeNull();
    const ids = [...first.body.items, ...second.body.items].map(
      (item: { id: string }) => item.id,
    );
    expect(new Set(ids).size).toBe(4);
    const replay = await get(`/wallets/${wallet.id}/ledger`)
      .query({ cursor: first.body.nextCursor, limit: 1 })
      .expect(200);
    expect(replay.body.items[0].id).toBe(second.body.items[0].id);
  });
  test('a wallet opened at zero begins its ledger at version 2', async () => {
    const wallet = await fixture.open('0');
    await fixture.apply(wallet.id, Kind.Win, '1');
    const response = await get(`/wallets/${wallet.id}/ledger`).expect(200);
    expect(
      response.body.items.map(
        (item: { walletVersion: number }) => item.walletVersion,
      ),
    ).toEqual([2]);
    expect(response.body.nextCursor).toBeNull();
  });
  test('rejects malformed wallet IDs, limits and query fields', async () => {
    await get('/wallets/invalid').expect(400);
    await get('/wallets/invalid/ledger').expect(400);
    const wallet = await fixture.open();
    for (const limit of ['0', '101', '-1', '1.5', '1e2', '', 'abc'])
      await get(`/wallets/${wallet.id}/ledger`).query({ limit }).expect(400);
    await get(`/wallets/${wallet.id}/ledger?limit=1&limit=2`).expect(400);
    await get(`/wallets/${wallet.id}/ledger`).query({ offset: 1 }).expect(400);
  });
  test('rejects malformed, unsupported-version and cross-wallet cursors', async () => {
    const wallet = await fixture.open();
    await fixture.apply(wallet.id, Kind.Win, '1');
    const page = await get(`/wallets/${wallet.id}/ledger`)
      .query({ limit: 1 })
      .expect(200);
    const other = await fixture.open();
    const crossWallet = await get(`/wallets/${other.id}/ledger`)
      .query({ cursor: page.body.nextCursor })
      .expect(400);
    expect(crossWallet.body.code).toBe('INVALID_LEDGER_CURSOR');
    for (const cursor of [
      'garbage',
      '%%%%',
      Buffer.from('{}').toString('base64url'),
      Buffer.from(
        JSON.stringify({ version: 2, walletId: wallet.id, afterVersion: 1 }),
      ).toString('base64url'),
      Buffer.from(
        JSON.stringify({ version: 1, walletId: wallet.id, afterVersion: -1 }),
      ).toString('base64url'),
    ]) {
      const response = await get(`/wallets/${wallet.id}/ledger`)
        .query({ cursor })
        .expect(400);
      expect(response.body.code).toBe('INVALID_LEDGER_CURSOR');
    }
    await get(`/wallets/${wallet.id}/ledger`).query({ cursor: '' }).expect(400);
  });
});

test('wallet reads return 503 on an unavailable database without leaking connection details', async () => {
  const orm = await MikroORM.init({
    ...createOrmOptions('postgresql://private:secret@127.0.0.1:1/unavailable'),
    logger: () => undefined,
  });
  const app = await httpApplication(orm);
  try {
    for (const suffix of ['', '/ledger']) {
      const response = await request(app.getHttpServer())
        .get(`/wallets/${randomUUID()}${suffix}`)
        .set('Authorization', 'Bearer test-token')
        .expect(503);
      expect(response.body.code).toBe('INFRASTRUCTURE_UNAVAILABLE');
      expect(JSON.stringify(response.body)).not.toContain('secret');
    }
  } finally {
    await app.close();
    await orm.close(true);
  }
});
