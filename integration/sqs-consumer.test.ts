import { WagerTransactionStatus } from '../src/wagering/domain/wager-types.js';
import 'reflect-metadata';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { MikroORM } from '@mikro-orm/postgresql';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createSqsFixture } from './sqs-fixture.js';
import { createFinancialFixture, sql } from './financial-fixture.js';
import { ProcessWagerService } from '../src/wagering/application/process-wager.service.js';
import { MikroOrmWagerStore } from '../src/wagering/infrastructure/mikro-orm-wager.store.js';
import { WagerMessageHandler } from '../src/messaging/infrastructure/wager-message.handler.js';
import { SqsRequestConsumer } from '../src/messaging/infrastructure/sqs-request.consumer.js';
import type {
  QueueDelivery,
  RequestQueue,
} from '../src/messaging/application/request-queue.js';
import { REQUEST_CONSUMER_NAME } from '../src/messaging/application/consumer-policy.js';
import {
  InboxSchema,
  LedgerSchema,
  WalletSchema,
  WagerSchema,
  OutboxSchema,
} from '../src/database/persistence/records.js';
import { MetricsService } from '../src/observability/metrics.service.js';
import { createOrmOptions } from '../src/database/orm-options.js';
import { MikroOrmReconciliationReader } from '../src/wallets/infrastructure/mikro-orm-reconciliation.reader.js';

const envelope = (
  wallet: { id: string; playerId: string },
  extra: Record<string, unknown> = {},
) => ({
  messageId: randomUUID(),
  type: 'WagerTransactionRequested',
  occurredAt: new Date().toISOString(),
  correlationId: 'sqs-integration',
  data: {
    providerId: 'provider-a',
    externalTransactionId: randomUUID(),
    idempotencyKey: randomUUID(),
    walletId: wallet.id,
    playerId: wallet.playerId,
    roundId: 'round',
    gameId: 'game',
    kind: 'BET',
    money: { amount: '25.00', currency: 'BRL' },
    ...extra,
  },
});

describe('SQS consumer with real PostgreSQL and LocalStack FIFO queues', () => {
  let db: Awaited<ReturnType<typeof createFinancialFixture>>;
  let sqs: Awaited<ReturnType<typeof createSqsFixture>>;
  let processor: ProcessWagerService;
  const metrics = new MetricsService();
  beforeAll(async () => {
    db = await createFinancialFixture();
    try {
      sqs = await createSqsFixture();
    } catch (error) {
      await db.close();
      throw error;
    }
    processor = new ProcessWagerService(new MikroOrmWagerStore(db.orm));
  }, 20000);
  afterAll(async () => {
    try {
      await sqs?.close();
    } finally {
      await db?.close();
    }
  });
  const queueWith = (overrides: Partial<RequestQueue> = {}): RequestQueue => ({
    receive: (signal) => sqs.queue.receive(signal),
    acknowledge: (delivery) => sqs.queue.acknowledge(delivery),
    changeVisibility: (delivery, seconds) =>
      sqs.queue.changeVisibility(delivery, seconds),
    deadLetter: (delivery, code) => sqs.queue.deadLetter(delivery, code),
    ...overrides,
  });
  const handler = (queue = queueWith(), useCase = processor) =>
    new WagerMessageHandler(useCase, queue, metrics);
  const receive = async () => {
    const delivery = await sqs.queue.receive(AbortSignal.timeout(5000));
    expect(delivery).toBeDefined();
    return delivery!;
  };
  const send = async (body: ReturnType<typeof envelope>) => {
    await sqs.send(body, body.data.walletId);
    return receive();
  };
  const check = async (walletId: string, balance: string) => {
    const report = await new MikroOrmReconciliationReader(db.orm).read(
      walletId,
    );
    expect(report?.consistent).toBe(true);
    expect(report?.storedBalance).toBe(balance);
  };
  const inbox = (messageId: string) =>
    db.orm.em
      .fork()
      .findOne(InboxSchema, { consumerName: REQUEST_CONSUMER_NAME, messageId });

  test('acknowledges only after inbox, transaction, ledger and outbox have committed', async () => {
    const wallet = await db.open();
    const body = envelope(wallet);
    let acknowledged = false;
    const queue = queueWith({
      acknowledge: async (delivery) => {
        const row = await inbox(body.messageId);
        expect(row?.outcome).toBe('ACCEPTED');
        expect(row?.processedAt).toBeInstanceOf(Date);
        expect(
          await db.orm.em
            .fork()
            .count(OutboxSchema, { transactionId: row!.transactionId! }),
        ).toBe(2);
        await check(wallet.id, '75.00');
        await sqs.queue.acknowledge(delivery);
        acknowledged = true;
      },
    });
    await handler(queue).handle(await send(body));
    expect(acknowledged).toBe(true);
    expect(await sqs.sourceMessages()).toHaveLength(0);
  });
  test('redeliveries keep one immutable inbox; a new message for the same operation records REPLAY', async () => {
    const wallet = await db.open();
    const body = envelope(wallet);
    await handler().handle(await send(body));
    const original = await inbox(body.messageId);
    await handler().handle(
      await send({
        ...body,
        occurredAt: new Date().toISOString(),
        correlationId: 'another-attempt',
        data: { ...body.data, money: { amount: '25', currency: 'BRL' } },
      }),
    );
    expect(await inbox(body.messageId)).toEqual(original);
    const replay = { ...body, messageId: randomUUID() };
    await handler().handle(await send(replay));
    expect((await inbox(replay.messageId))?.outcome).toBe('REPLAY');
    expect((await inbox(replay.messageId))?.transactionId).toBe(
      original?.transactionId,
    );
    expect(
      await db.orm.em.fork().count(LedgerSchema, { walletId: wallet.id }),
    ).toBe(2);
    await check(wallet.id, '75.00');
  });
  test('same message ID with changed business data goes to DLQ without rewriting the inbox', async () => {
    const wallet = await db.open();
    const body = envelope(wallet);
    await handler().handle(await send(body));
    const original = await inbox(body.messageId);
    await handler().handle(
      await send({
        ...body,
        data: { ...body.data, money: { amount: '26', currency: 'BRL' } },
      }),
    );
    const messages = await sqs.readDlq();
    expect(
      messages.some(
        (message) =>
          message.MessageAttributes?.failureCode?.StringValue ===
          'INBOX_PAYLOAD_CONFLICT',
      ),
    ).toBe(true);
    expect(await inbox(body.messageId)).toEqual(original);
    await check(wallet.id, '75.00');
  });
  test('operation identity conflict commits an auditable CONFLICT inbox without financial effects', async () => {
    const wallet = await db.open();
    const body = envelope(wallet);
    await handler().handle(await send(body));
    const conflict = {
      ...body,
      messageId: randomUUID(),
      data: { ...body.data, money: { amount: '26', currency: 'BRL' } },
    };
    await handler().handle(await send(conflict));
    const row = await inbox(conflict.messageId);
    expect(row?.outcome).toBe('CONFLICT');
    expect(row?.transactionId).toBeNull();
    await handler().handle(await send(conflict));
    expect(await inbox(conflict.messageId)).toEqual(row);
    await check(wallet.id, '75.00');
  });
  test('concurrent inbox identity collision across different wallet locks commits only one operation', async () => {
    const wallets = await Promise.all([db.open(), db.open()]);
    const messageId = randomUUID();
    const deliveries: QueueDelivery[] = [];
    for (const wallet of wallets)
      deliveries.push(await send({ ...envelope(wallet), messageId }));
    await Promise.all(deliveries.map((delivery) => handler().handle(delivery)));
    const row = await inbox(messageId);
    expect(row?.outcome).toBe('ACCEPTED');
    const reports = await Promise.all(
      wallets.map((wallet) =>
        new MikroOrmReconciliationReader(db.orm).read(wallet.id),
      ),
    );
    expect(reports.every((report) => report?.consistent)).toBe(true);
    expect(reports.map((report) => report!.storedBalance).sort()).toEqual([
      '100.00',
      '75.00',
    ]);
    expect(await db.orm.em.fork().count(InboxSchema, { messageId })).toBe(1);
  });
  test('business rejection and pending reference are durable outcomes and are acknowledged', async () => {
    const wallet = await db.open();
    for (const changes of [
      { money: { amount: '1000', currency: 'BRL' } },
      { kind: 'REFUND', referenceExternalTransactionId: randomUUID() },
    ]) {
      const body = envelope(wallet, changes);
      await handler().handle(await send(body));
      const row = await inbox(body.messageId);
      expect(row?.outcome).toBe('ACCEPTED');
      const tx = await db.orm.em
        .fork()
        .findOneOrFail(WagerSchema, row!.transactionId!);
      expect(tx.status).toBe(
        changes.kind
          ? WagerTransactionStatus.PendingReference
          : WagerTransactionStatus.Rejected,
      );
    }
    expect(await sqs.sourceMessages()).toHaveLength(0);
    await check(wallet.id, '100.00');
  });
  test('outbox failure rolls back the inbox and all financial effects', async () => {
    await db.transaction(async (em) => {
      await sql(
        em,
        `create function fail_sqs_event() returns trigger language plpgsql as $$ begin
        if new.payload->>'correlationId' = 'fail-sqs-event' then raise exception 'PRIVATE_FAILURE_DETAILS' using errcode = '23514'; end if;
        return new; end $$`,
      );
      await sql(
        em,
        'create trigger fail_sqs_event before insert on outbox_messages for each row execute function fail_sqs_event()',
      );
    });
    const wallet = await db.open();
    const body = { ...envelope(wallet), correlationId: 'fail-sqs-event' };
    await handler().handle(await send(body));
    expect(await inbox(body.messageId)).toBeNull();
    expect(
      await db.orm.em
        .fork()
        .count(WagerSchema, { idempotencyKey: body.data.idempotencyKey }),
    ).toBe(0);
    await check(wallet.id, '100.00');
    await handler().handle(
      await send({ ...body, correlationId: 'recover-sqs-event' }),
    );
    await check(wallet.id, '75.00');
  });
  test('transient database outage leaves the delivery retryable and recovery applies once', async () => {
    const wallet = await db.open();
    const body = envelope(wallet);
    const delivery = await send(body);
    const unavailable = await MikroORM.init({
      ...createOrmOptions(
        'postgresql://private:secret@127.0.0.1:1/unavailable',
      ),
      logger: () => undefined,
    });
    try {
      await handler(
        queueWith(),
        new ProcessWagerService(new MikroOrmWagerStore(unavailable)),
      ).handle(delivery);
      expect(await inbox(body.messageId)).toBeNull();
      expect(await sqs.sourceMessages()).toHaveLength(0);
    } finally {
      await unavailable.close(true);
    }
    await sqs.queue.changeVisibility(delivery, 0);
    const retry = await receive();
    expect(retry.receiveCount).toBeGreaterThan(1);
    await handler().handle(retry);
    await check(wallet.id, '75.00');
  });
  test('ack failure after commit redelivers safely instead of treating it as a permanent processing failure', async () => {
    const wallet = await db.open();
    const body = envelope(wallet);
    const delivery = await send(body);
    expect(
      await handler(
        queueWith({
          acknowledge: async () => {
            throw new Error('ack-unavailable');
          },
        }),
      )
        .handle(delivery)
        .catch((error: unknown) => error),
    ).toMatchObject({ message: 'ack-unavailable' });
    expect((await inbox(body.messageId))?.outcome).toBe('ACCEPTED');
    await sqs.queue.changeVisibility(delivery, 0);
    await handler().handle(await receive());
    expect(
      await db.orm.em.fork().count(LedgerSchema, { walletId: wallet.id }),
    ).toBe(2);
    await check(wallet.id, '75.00');
  });
  test('malformed JSON, reserved operations and incorrect groups go to the DLQ', async () => {
    const wallet = await db.open();
    for (const [body, group] of [
      ['{invalid-json', wallet.id],
      [envelope(wallet, { kind: 'OPENING' }), wallet.id],
      [envelope(wallet), randomUUID()],
    ] as const) {
      await sqs.send(body, group);
      await handler().handle(await receive());
    }
    const messages = await sqs.readDlq();
    expect(
      messages.filter(
        (message) =>
          message.MessageAttributes?.failureCode?.StringValue ===
          'INVALID_MESSAGE_ENVELOPE',
      ).length,
    ).toBeGreaterThanOrEqual(2);
    expect(
      messages.some(
        (message) =>
          message.MessageAttributes?.failureCode?.StringValue ===
          'INVALID_MESSAGE_GROUP',
      ),
    ).toBe(true);
    await check(wallet.id, '100.00');
  });
  test('DLQ publication failure preserves the source delivery', async () => {
    const wallet = await db.open();
    await sqs.send('invalid', wallet.id);
    const delivery = await receive();
    expect(
      await handler(
        queueWith({
          deadLetter: async () => {
            throw new Error('dlq-unavailable');
          },
        }),
      )
        .handle(delivery)
        .catch((error: unknown) => error),
    ).toMatchObject({ message: 'dlq-unavailable' });
    await sqs.queue.changeVisibility(delivery, 0);
    await handler().handle(await receive());
    expect(await sqs.sourceMessages()).toHaveLength(0);
  });
  test('five transient deliveries exhaust the bound and reach the DLQ', async () => {
    const wallet = await db.open();
    const body = envelope(wallet);
    let delivery = await send(body);
    for (let count = 1; count < 5; count++) {
      await sqs.queue.changeVisibility(delivery, 0);
      delivery = await receive();
    }
    expect(delivery.receiveCount).toBe(5);
    const unavailable = await MikroORM.init({
      ...createOrmOptions(
        'postgresql://private:secret@127.0.0.1:1/unavailable',
      ),
      logger: () => undefined,
    });
    try {
      await handler(
        queueWith(),
        new ProcessWagerService(new MikroOrmWagerStore(unavailable)),
      ).handle(delivery);
    } finally {
      await unavailable.close(true);
    }
    expect(
      (await sqs.readDlq()).some(
        (message) =>
          message.MessageAttributes?.failureCode?.StringValue ===
          'RETRY_EXHAUSTED',
      ),
    ).toBe(true);
    expect(await inbox(body.messageId)).toBeNull();
    await check(wallet.id, '100.00');
  });
  test('a worker killed after commit and before ack recovers through the durable inbox', async () => {
    const wallet = await db.open();
    const body = envelope(wallet);
    await sqs.send(body, wallet.id);
    const child = Bun.spawn(
      [process.execPath, resolve(import.meta.dirname, 'sqs-crash-worker.js')],
      {
        env: {
          ...process.env,
          TEST_DB_SCHEMA: db.schema,
          SQS_REQUEST_QUEUE_NAME: sqs.config.getOrThrow(
            'SQS_REQUEST_QUEUE_NAME',
          ),
        },
        stdout: 'pipe',
        stderr: 'pipe',
      },
    );
    const reader = child.stdout.getReader();
    let delivery: Pick<QueueDelivery, 'receiptHandle' | 'brokerMessageId'>;
    try {
      let output = '';
      const decoder = new TextDecoder();
      while (!output.includes('\n')) {
        const chunk = await reader.read();
        if (chunk.done) throw new Error('Worker exited before committing');
        output += decoder.decode(chunk.value);
      }
      delivery = JSON.parse(output.split('\n')[0]!) as typeof delivery;
      expect((await inbox(body.messageId))?.outcome).toBe('ACCEPTED');
    } finally {
      reader.releaseLock();
      child.kill('SIGKILL');
      await child.exited;
    }
    expect(await new Response(child.stderr).text()).toBe('');
    await sqs.queue.changeVisibility(
      { ...delivery!, body: '', receiveCount: 1 },
      0,
    );
    await handler().handle(await receive());
    expect(
      await db.orm.em.fork().count(LedgerSchema, { walletId: wallet.id }),
    ).toBe(2);
    await check(wallet.id, '75.00');
  }, 20000);
  test('shutdown waits for an active transaction and acknowledges it before draining', async () => {
    const queues = await createSqsFixture();
    try {
      const wallet = await db.open();
      const body = envelope(wallet);
      const store = new MikroOrmWagerStore(db.orm);
      let notify!: () => void;
      let release!: () => void;
      const persisted = new Promise<void>((resolve) => {
        notify = resolve;
      });
      const finish = new Promise<void>((resolve) => {
        release = resolve;
      });
      const paused = new ProcessWagerService({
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
      const consumer = new SqsRequestConsumer(
        queues.queue,
        handler(queues.queue, paused),
        queues.config,
      );
      consumer.onApplicationBootstrap();
      let stopped = false;
      let stopping: Promise<void> | undefined;
      try {
        await queues.send(body, wallet.id);
        await persisted;
        stopping = consumer.beforeApplicationShutdown().then(() => {
          stopped = true;
        });
        await delay(25);
        expect(stopped).toBe(false);
        expect(await inbox(body.messageId)).toBeNull();
      } finally {
        release();
        await (stopping ?? consumer.beforeApplicationShutdown());
      }
      expect((await inbox(body.messageId))?.outcome).toBe('ACCEPTED');
      expect(await queues.sourceMessages()).toHaveLength(0);
      await check(wallet.id, '75.00');
    } finally {
      await queues.close();
    }
  }, 15000);
  test('two real consumers process distinct wallets and cancel long polling on shutdown', async () => {
    const queues = await createSqsFixture();
    try {
      const wallets = await Promise.all(
        Array.from({ length: 4 }, () => db.open()),
      );
      const consumers = Array.from(
        { length: 2 },
        () =>
          new SqsRequestConsumer(
            queues.queue,
            handler(queues.queue),
            queues.config,
          ),
      );
      consumers.forEach((consumer) => consumer.onApplicationBootstrap());
      try {
        for (const wallet of wallets)
          await queues.send(envelope(wallet), wallet.id);
        const expires = Date.now() + 10000;
        while (true) {
          const rows = await db.orm.em.fork().find(WalletSchema, {
            id: { $in: wallets.map((wallet) => wallet.id) },
          });
          if (rows.every((row) => row.balance === '75.00')) break;
          if (Date.now() > expires) throw new Error('Consumers did not finish');
          await delay(25);
        }
      } finally {
        await Promise.all(
          consumers.map((consumer) => consumer.beforeApplicationShutdown()),
        );
      }
      expect(await queues.sourceMessages()).toHaveLength(0);
      for (const wallet of wallets) await check(wallet.id, '75.00');
      expect(metrics.render()).toContain('sqs_requests_retries_total 1');
    } finally {
      await queues.close();
    }
  }, 20000);
});
