import 'reflect-metadata';
import { beforeEach, afterEach, describe, expect, test } from 'bun:test';
import type { INestApplication } from '@nestjs/common';
import { MikroORM } from '@mikro-orm/postgresql';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { createFinancialFixture, sql } from './financial-fixture.js';
import { wagerHttpApplication } from './wager-http-fixture.js';
import { httpApplication } from './wallet-http-fixture.js';
import { createSqsFixture } from './sqs-fixture.js';
import { MetricsService } from '../src/observability/metrics.service.js';
import { ProcessWagerService } from '../src/wagering/application/process-wager.service.js';
import { RetryReferenceService } from '../src/wagering/application/retry-reference.service.js';
import { MikroOrmWagerStore } from '../src/wagering/infrastructure/mikro-orm-wager.store.js';
import { WagerMessageHandler } from '../src/messaging/infrastructure/wager-message.handler.js';
import { WagerSchema } from '../src/database/persistence/records.js';
import { createOrmOptions } from '../src/database/orm-options.js';

const body = (
  wallet: { id: string; playerId: string },
  extra: Record<string, unknown> = {},
) => ({
  walletId: wallet.id,
  playerId: wallet.playerId,
  providerId: 'telemetry-test',
  externalTransactionId: randomUUID(),
  roundId: 'round',
  gameId: 'game',
  kind: 'BET',
  money: { amount: '25', currency: 'BRL' },
  ...extra,
});
const metric = (metrics: MetricsService, key: string) =>
  Number(
    metrics
      .render()
      .split('\n')
      .find((line) => line.startsWith(key + ' '))!
      .slice(key.length + 1),
  );

describe('wager telemetry over HTTP, PostgreSQL and LocalStack', () => {
  let fixture: Awaited<ReturnType<typeof createFinancialFixture>>;
  let app: INestApplication;
  let metrics: MetricsService;
  beforeEach(async () => {
    fixture = await createFinancialFixture();
    app = await wagerHttpApplication(fixture.orm);
    metrics = app.get(MetricsService);
  }, 15000);
  afterEach(async () => {
    try {
      await app?.close();
    } finally {
      await fixture?.close();
    }
  });
  const post = (command: object, key: string, target = app) =>
    request(target.getHttpServer())
      .post('/wagering/transactions')
      .set('Authorization', 'Bearer test-token')
      .set('Idempotency-Key', key)
      .send(command);
  test('HTTP commit, replay, conflict and invalid key have distinct attempt/transition semantics', async () => {
    const wallet = await fixture.open();
    const command = body(wallet);
    const key = randomUUID();
    await post(command, key).expect(200);
    await post(command, key).expect(200);
    await post(
      { ...command, money: { amount: '26', currency: 'BRL' } },
      key,
    ).expect(409);
    await request(app.getHttpServer())
      .post('/wagering/transactions')
      .set('Authorization', 'Bearer test-token')
      .send(command)
      .expect(400);
    expect(
      metric(metrics, 'wager_operations_accepted_total{ingress="http"}'),
    ).toBe(1);
    expect(
      metric(
        metrics,
        'wager_outcome_transitions_total{ingress="http",status="PROCESSED"}',
      ),
    ).toBe(1);
    expect(metric(metrics, 'wager_duplicates_total{ingress="http"}')).toBe(1);
    expect(
      metric(metrics, 'wager_identity_conflicts_total{ingress="http"}'),
    ).toBe(1);
    expect(
      metric(
        metrics,
        'wager_processing_attempts_total{ingress="http",outcome="invalid"}',
      ),
    ).toBe(1);
    expect(
      metric(
        metrics,
        'wager_processing_duration_seconds_count{ingress="http"}',
      ),
    ).toBe(4);
    await request(app.getHttpServer())
      .post('/wagering/transactions')
      .send(command)
      .expect(401);
    await post({}, randomUUID()).expect(400);
    expect(
      metric(
        metrics,
        'wager_processing_duration_seconds_count{ingress="http"}',
      ),
    ).toBe(4);
    const scrape = await request(app.getHttpServer())
      .get('/metrics')
      .set('Authorization', 'Bearer test-token')
      .expect(200);
    expect(scrape.text).not.toContain(wallet.id);
    expect(scrape.text).not.toContain(command.externalTransactionId);
    await request(app.getHttpServer()).get('/metrics').expect(401);
  });
  test('rolled-back event writes count an error/duration but no accepted or committed outcome', async () => {
    const wallet = await fixture.open();
    const command = body(wallet);
    const key = randomUUID();
    await fixture.transaction(async (em) => {
      await sql(
        em,
        `create function telemetry_failure() returns trigger language plpgsql as $$ begin
        raise exception 'PRIVATE_TELEMETRY_FAILURE' using errcode='23514'; end $$`,
      );
      await sql(
        em,
        'create trigger telemetry_failure before insert on outbox_messages for each row execute function telemetry_failure()',
      );
    });
    await post(command, key).expect(500);
    expect(
      metric(metrics, 'wager_operations_accepted_total{ingress="http"}'),
    ).toBe(0);
    expect(
      metric(
        metrics,
        'wager_outcome_transitions_total{ingress="http",status="PROCESSED"}',
      ),
    ).toBe(0);
    expect(
      metric(
        metrics,
        'wager_processing_attempts_total{ingress="http",outcome="error"}',
      ),
    ).toBe(1);
    expect(
      metric(
        metrics,
        'wager_processing_duration_seconds_count{ingress="http"}',
      ),
    ).toBe(1);
    expect(
      await fixture.orm.em.fork().count(WagerSchema, { idempotencyKey: key }),
    ).toBe(0);
    await fixture.transaction(async (em) => {
      await sql(em, 'drop trigger telemetry_failure on outbox_messages');
    });
    await post(command, key).expect(200);
    expect(
      metric(metrics, 'wager_operations_accepted_total{ingress="http"}'),
    ).toBe(1);
  });
  test('SQS and HTTP share committed metrics while redelivery counts only another attempt/replay', async () => {
    const sqs = await createSqsFixture();
    try {
      const wallet = await fixture.open();
      const command = body(wallet);
      const key = randomUUID();
      const envelope = {
        messageId: randomUUID(),
        type: 'WagerTransactionRequested',
        occurredAt: new Date().toISOString(),
        data: { ...command, idempotencyKey: key },
      };
      const handler = new WagerMessageHandler(
        new ProcessWagerService(new MikroOrmWagerStore(fixture.orm), metrics),
        sqs.queue,
        metrics,
      );
      for (let n = 0; n < 2; n++) {
        await sqs.send(envelope, wallet.id);
        const delivery = await sqs.queue.receive(AbortSignal.timeout(5000));
        await handler.handle(delivery!);
      }
      await post(command, key).expect(200);
      expect(
        metric(metrics, 'wager_operations_accepted_total{ingress="sqs"}'),
      ).toBe(1);
      expect(
        metric(metrics, 'wager_operations_accepted_total{ingress="http"}'),
      ).toBe(0);
      expect(
        metric(
          metrics,
          'wager_outcome_transitions_total{ingress="sqs",status="PROCESSED"}',
        ),
      ).toBe(1);
      expect(metric(metrics, 'wager_duplicates_total{ingress="sqs"}')).toBe(1);
      expect(metric(metrics, 'wager_duplicates_total{ingress="http"}')).toBe(1);
      expect(
        metric(
          metrics,
          'wager_processing_duration_seconds_count{ingress="sqs"}',
        ),
      ).toBe(2);
    } finally {
      await sqs.close();
    }
  });
  test('pending acceptance, waiting retry and terminal resolution are not counted as three new operations', async () => {
    const wallet = await fixture.open();
    const reference = randomUUID();
    const command = body(wallet, {
      kind: 'REFUND',
      referenceExternalTransactionId: reference,
    });
    const key = randomUUID();
    const accepted = await post(command, key).expect(202);
    const retry = new RetryReferenceService(
      new MikroOrmWagerStore(fixture.orm),
      metrics,
    );
    const due = () =>
      fixture.transaction((em) =>
        sql(
          em,
          "update wager_transactions set next_reference_attempt_at=clock_timestamp()-interval '1 millisecond' where id=?",
          [accepted.body.transactionId],
        ),
      );
    await due();
    await retry.execute();
    expect(await retry.execute()).toBeUndefined();
    expect(
      metric(
        metrics,
        'wager_processing_duration_seconds_count{ingress="reference"}',
      ),
    ).toBe(1);
    expect(
      metric(
        metrics,
        'wager_outcome_transitions_total{ingress="reference",status="PENDING_REFERENCE"}',
      ),
    ).toBe(0);
    await post(
      body(wallet, { externalTransactionId: reference }),
      randomUUID(),
    ).expect(200);
    await due();
    await retry.execute();
    expect(
      metric(
        metrics,
        'wager_outcome_transitions_total{ingress="http",status="PENDING_REFERENCE"}',
      ),
    ).toBe(1);
    expect(
      metric(
        metrics,
        'wager_outcome_transitions_total{ingress="reference",status="PROCESSED"}',
      ),
    ).toBe(1);
    expect(
      metric(metrics, 'wager_operations_accepted_total{ingress="reference"}'),
    ).toBe(0);
    expect(
      metric(metrics, 'wager_operations_accepted_total{ingress="http"}'),
    ).toBe(2);
  });
  test('connection refusal records unavailable duration without claiming a lock conflict or commit', async () => {
    const unavailable = await MikroORM.init({
      ...createOrmOptions(
        'postgresql://private:secret@127.0.0.1:1/unavailable',
      ),
      logger: () => undefined,
    });
    const unavailableApp = await wagerHttpApplication(unavailable);
    try {
      await post(
        body({ id: randomUUID(), playerId: randomUUID() }),
        randomUUID(),
        unavailableApp,
      ).expect(503);
      const observed = unavailableApp.get(MetricsService);
      expect(
        metric(
          observed,
          'wager_processing_attempts_total{ingress="http",outcome="unavailable"}',
        ),
      ).toBe(1);
      expect(
        metric(
          observed,
          'wager_processing_duration_seconds_count{ingress="http"}',
        ),
      ).toBe(1);
      expect(
        metric(observed, 'wager_operations_accepted_total{ingress="http"}'),
      ).toBe(0);
      expect(
        metric(
          observed,
          'wager_database_conflicts_total{ingress="http",category="lock_unavailable"}',
        ),
      ).toBe(0);
    } finally {
      await unavailableApp.close();
      await unavailable.close(true);
    }
  });
  test('a real lock timeout is counted as lock-unavailable and remains retryable', async () => {
    const wallet = await fixture.open();
    const command = body(wallet);
    const key = randomUUID();
    const options = createOrmOptions(process.env.DATABASE_URL ?? '');
    const orm = await MikroORM.init({
      ...options,
      schema: fixture.schema,
      logger: () => undefined,
      driverOptions: {
        ...options.driverOptions,
        options: '-c lock_timeout=100ms',
      },
    });
    const lockedApp = await wagerHttpApplication(orm);
    try {
      const locker = await (
        await fixture.orm.em.getConnection().getNativeClient()
      ).connect();
      try {
        await locker.query('begin');
        await locker.query(
          `select id from "${fixture.schema}".wallets where id=$1 for update`,
          [wallet.id],
        );
        await post(command, key, lockedApp).timeout(3000).expect(503);
      } finally {
        await locker.query('rollback');
        locker.release();
      }
      const observed = lockedApp.get(MetricsService);
      expect(
        metric(
          observed,
          'wager_database_conflicts_total{ingress="http",category="lock_unavailable"}',
        ),
      ).toBe(1);
      expect(
        metric(
          observed,
          'wager_database_conflicts_total{ingress="http",category="query_cancelled"}',
        ),
      ).toBe(0);
      expect(
        metric(observed, 'wager_operations_accepted_total{ingress="http"}'),
      ).toBe(0);
      await post(command, key, lockedApp).expect(200);
      expect(
        metric(
          observed,
          'wager_processing_duration_seconds_count{ingress="http"}',
        ),
      ).toBe(2);
    } finally {
      await lockedApp.close();
      await orm.close(true);
    }
  });
  test('a real deadlock reports one bounded category and only the surviving commit', async () => {
    const [a, b] = await Promise.all([fixture.open(), fixture.open()]);
    await fixture.transaction(async (em) => {
      await sql(
        em,
        `create function metric_deadlock() returns trigger language plpgsql set search_path from current as $$ begin
        if new.correlation_id='probe-A' then perform id from wallets where id='${b!.id}' for update;
        elsif new.correlation_id='probe-B' then perform id from wallets where id='${a!.id}' for update; end if;
        return new; end $$`,
      );
      await sql(
        em,
        'create trigger metric_deadlock before insert on wager_transactions for each row execute function metric_deadlock()',
      );
    });
    const store = new MikroOrmWagerStore(fixture.orm);
    let count = 0;
    let release!: () => void;
    const ready = new Promise<void>((resolve) => {
      release = resolve;
    });
    const processor = new ProcessWagerService(
      {
        findById: (id) => store.findById(id),
        findByExternal: (provider, id) => store.findByExternal(provider, id),
        withLockedWallet: (id, work) =>
          store.withLockedWallet(id, (session) =>
            work({
              ...session,
              reserve: async (...args) => {
                if (++count === 2) release();
                await ready;
                return session.reserve(...args);
              },
            }),
          ),
      },
      metrics,
    );
    const results = await Promise.allSettled([
      processor.execute(
        { ...body(a!), idempotencyKey: randomUUID() },
        { correlationId: 'probe-A' },
      ),
      processor.execute(
        { ...body(b!), idempotencyKey: randomUUID() },
        { correlationId: 'probe-B' },
      ),
    ]);
    expect(
      results.filter((result) => result.status === 'fulfilled'),
    ).toHaveLength(1);
    expect(
      metric(
        metrics,
        'wager_database_conflicts_total{ingress="http",category="deadlock"}',
      ),
    ).toBe(1);
    expect(
      metric(metrics, 'wager_operations_accepted_total{ingress="http"}'),
    ).toBe(1);
    expect(
      metric(
        metrics,
        'wager_processing_attempts_total{ingress="http",outcome="unavailable"}',
      ),
    ).toBe(1);
    expect(
      metric(
        metrics,
        'wager_processing_duration_seconds_count{ingress="http"}',
      ),
    ).toBe(2);
  }, 10000);
  test('internal opening counter excludes zero openings and duplicate wallet conflicts', async () => {
    const walletApp = await httpApplication(fixture.orm);
    try {
      const command = {
        playerId: randomUUID(),
        initialBalance: { amount: '100', currency: 'BRL' },
      };
      const create = (data: object) =>
        request(walletApp.getHttpServer())
          .post('/wallets')
          .set('Authorization', 'Bearer test-token')
          .send(data);
      await create(command).expect(201);
      await create(command).expect(409);
      await create({
        playerId: randomUUID(),
        initialBalance: { amount: '0', currency: 'BRL' },
      }).expect(201);
      expect(
        metric(
          walletApp.get(MetricsService),
          'wallet_opening_transactions_total',
        ),
      ).toBe(1);
    } finally {
      await walletApp.close();
    }
  });
});
