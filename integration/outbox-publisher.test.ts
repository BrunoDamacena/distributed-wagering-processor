import { randomUUID } from 'node:crypto';
import { ProcessWagerService } from '../src/wagering/application/process-wager.service.js';
import { MikroOrmWagerStore } from '../src/wagering/infrastructure/mikro-orm-wager.store.js';
import 'reflect-metadata';
import { beforeEach, afterEach, describe, expect, test } from 'bun:test';
import { ConfigService } from '@nestjs/config';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createOutboxFixture } from './outbox-fixture.js';
import { OutboxSchema } from '../src/database/persistence/records.js';
import { WagerTransactionKind } from '../src/wagering/domain/wager-types.js';
import { PublishOutboxService } from '../src/messaging/application/publish-outbox.service.js';
import { MikroOrmOutboxStore } from '../src/messaging/infrastructure/mikro-orm-outbox.store.js';
import { SqsEventPublisher } from '../src/messaging/infrastructure/sqs-event.publisher.js';
import { OutboxPublisherWorker } from '../src/messaging/infrastructure/outbox-publisher.worker.js';
import { SqsClientService } from '../src/infrastructure/sqs-client.service.js';
import { MetricsService } from '../src/observability/metrics.service.js';
import { MikroOrmReconciliationReader } from '../src/wallets/infrastructure/mikro-orm-reconciliation.reader.js';

describe('outbox publication with real PostgreSQL and LocalStack', () => {
  let fixture: Awaited<ReturnType<typeof createOutboxFixture>>;
  beforeEach(async () => {
    fixture = await createOutboxFixture();
  }, 15000);
  afterEach(async () => {
    await fixture?.close();
  });
  const rows = () => fixture.db.orm.em.fork().find(OutboxSchema, {});
  const pending = () =>
    fixture.db.orm.em.fork().count(OutboxSchema, { publishedAt: null });
  const claim = async () => {
    const result = await fixture.store.claim();
    expect(result).toBeDefined();
    return result!;
  };
  const child = (mode: string) =>
    Bun.spawn(
      [
        process.execPath,
        resolve(import.meta.dirname, 'outbox-process-worker.js'),
      ],
      {
        env: {
          ...process.env,
          TEST_DB_SCHEMA: fixture.db.schema,
          TEST_OUTBOX_MODE: mode,
          SQS_EVENT_QUEUE_NAME: fixture.config.getOrThrow<string>(
            'SQS_EVENT_QUEUE_NAME',
          ),
        },
        stdout: 'pipe',
        stderr: 'pipe',
      },
    );

  test('publishes exact committed envelopes with stable IDs and wallet FIFO groups', async () => {
    const wallet = await fixture.db.open();
    await fixture.db.apply(wallet.id, WagerTransactionKind.Bet, '25');
    await fixture.db.apply(wallet.id, WagerTransactionKind.Loss, '0');
    const original = await rows();
    await fixture.drain();
    const events = await fixture.events();
    expect(events).toHaveLength(5);
    expect(new Set(events.map((event) => event.payload.eventId))).toEqual(
      new Set(original.map((row) => row.id)),
    );
    for (const row of original) {
      const received = events.find((event) => event.payload.eventId === row.id);
      expect(received?.payload).toEqual(row.payload);
      expect(received?.group).toBe(wallet.id);
    }
    expect(await pending()).toBe(0);
    for (const row of await rows()) {
      expect(row.attempts).toBe(1);
      expect(row.publishedAt).toBeInstanceOf(Date);
      expect(row.claimToken).toBeNull();
    }
    expect(await fixture.relay.execute()).toBeUndefined();
    expect(
      (await new MikroOrmReconciliationReader(fixture.db.orm).read(wallet.id))
        ?.storedBalance,
    ).toBe('75.00');
  });
  test('uncommitted financial events cannot be claimed or sent', async () => {
    const wallet = await fixture.db.open();
    await fixture.drain();
    expect(await fixture.events()).toHaveLength(2);
    const store = new MikroOrmWagerStore(fixture.db.orm);
    let notify!: () => void;
    let release!: () => void;
    const inserted = new Promise<void>((resolve) => {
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
        providerId: 'outbox-test',
        externalTransactionId: randomUUID(),
        idempotencyKey: randomUUID(),
        walletId: wallet.id,
        playerId: wallet.playerId,
        roundId: 'round',
        gameId: 'game',
        kind: WagerTransactionKind.Bet,
        money: { amount: '25', currency: 'BRL' },
      },
      { correlationId: 'uncommitted-event' },
    );
    await inserted;
    try {
      expect(await fixture.relay.execute()).toBeUndefined();
      expect(await pending()).toBe(0);
    } finally {
      release();
      await processing;
    }
    await fixture.drain();
    const events = await fixture.events();
    expect(events).toHaveLength(2);
    expect(
      events.every(
        (event) => event.payload.correlationId === 'uncommitted-event',
      ),
    ).toBe(true);
  }, 10000);
  test('concurrent claims take one unpublished head per wallet without blocking other wallets', async () => {
    await Promise.all([fixture.db.open(), fixture.db.open()]);
    const claims = await Promise.all(
      Array.from({ length: 8 }, () =>
        new MikroOrmOutboxStore(fixture.db.orm).claim(),
      ),
    );
    const owned = claims.filter((item) => item !== undefined);
    expect(owned).toHaveLength(2);
    expect(new Set(owned.map((item) => item.aggregateId)).size).toBe(2);
    expect(new Set(owned.map((item) => item.claimToken)).size).toBe(2);
    for (const item of owned)
      expect(await fixture.store.markPublished(item)).toBe(true);
    // Settlement above is a store/fencing test, not a transport-delivery assertion.
    await fixture.drain();
    expect(await pending()).toBe(0);
  });
  test('a failed SQS send persists backoff and blocks only that wallet until recovery', async () => {
    await fixture.db.open();
    const unavailable = new SqsClientService(
      new ConfigService({
        AWS_REGION: 'us-east-1',
        SQS_ENDPOINT: 'http://127.0.0.1:1',
      }),
    );
    try {
      const badPublisher = new SqsEventPublisher(unavailable, fixture.config);
      const result = await new PublishOutboxService(
        fixture.store,
        badPublisher,
      ).execute();
      expect(result?.outcome).toBe('retry');
      const row = await fixture.db.orm.em
        .fork()
        .findOneOrFail(OutboxSchema, result!.message.id);
      expect(row.lastErrorCode).toBe('EVENT_PUBLISH_FAILED');
      expect(row.attempts).toBe(1);
      expect(row.publishedAt).toBeNull();
      expect(row.claimToken).toBeNull();
      expect(row.nextAttemptAt.getTime()).toBeGreaterThan(
        row.occurredAt.getTime(),
      );
      await fixture.db.orm.em.fork().nativeUpdate(OutboxSchema, row.id, {
        nextAttemptAt: new Date(Date.now() + 60000),
      });
      expect(await fixture.store.claim()).toBeUndefined();
      // A different wallet can still publish while the failed head is backed off.
      await fixture.db.open();
      expect((await fixture.relay.execute())?.outcome).toBe('published');
      await fixture.makeDue(row.id);
      await fixture.drain();
      expect(await pending()).toBe(0);
      expect((await rows()).find((item) => item.id === row.id)?.attempts).toBe(
        2,
      );
      expect(await fixture.events()).toHaveLength(4);
    } finally {
      unavailable.onApplicationShutdown();
    }
  });
  test('expired leases are reclaimable and old tokens cannot publish or retry a new claim', async () => {
    await fixture.db.open();
    const old = await claim();
    await fixture.expire(old.id);
    expect(await fixture.store.markPublished(old)).toBe(false);
    expect(await fixture.store.scheduleRetry(old)).toBe(false);
    const replacement = await claim();
    expect(replacement.id).toBe(old.id);
    expect(replacement.claimToken).not.toBe(old.claimToken);
    expect(replacement.attempts).toBe(2);
    expect(await fixture.store.markPublished(old)).toBe(false);
    expect(await fixture.store.scheduleRetry(old)).toBe(false);
    await fixture.publisher.publish(replacement);
    expect(await fixture.store.markPublished(replacement)).toBe(true);
    expect(await fixture.store.markPublished(replacement)).toBe(false);
    await fixture.drain();
    expect(await fixture.events()).toHaveLength(2);
  });
  test('transport I/O holds no outbox row lock or financial wallet lock', async () => {
    const wallet = await fixture.db.open();
    const relay = new PublishOutboxService(fixture.store, {
      publish: async (message) => {
        // This write would time out if the claim transaction still held the row during network I/O.
        await fixture.db.orm.em
          .fork()
          .nativeUpdate(OutboxSchema, message.id, { lastErrorCode: 'PROBE' });
        await fixture.db.apply(wallet.id, WagerTransactionKind.Bet, '25');
        await fixture.publisher.publish(message);
      },
    });
    expect((await relay.execute())?.outcome).toBe('published');
    await fixture.drain();
    const report = await new MikroOrmReconciliationReader(fixture.db.orm).read(
      wallet.id,
    );
    expect(report?.consistent).toBe(true);
    expect(report?.storedBalance).toBe('75.00');
  });
  test('send success followed by database acknowledgement failure leaves a recoverable lease', async () => {
    await fixture.db.open();
    const store = fixture.store;
    const relay = new PublishOutboxService(
      {
        claim: () => store.claim(),
        scheduleRetry: (message) => store.scheduleRetry(message),
        stats: () => store.stats(),
        markPublished: async () => {
          throw new Error('settlement-unavailable');
        },
      },
      fixture.publisher,
    );
    expect(
      await relay.execute().catch((error: unknown) => error),
    ).toMatchObject({ message: 'settlement-unavailable' });
    const leased = (await rows()).find((row) => row.claimToken !== null)!;
    expect(leased.publishedAt).toBeNull();
    expect(leased.lastErrorCode).toBeNull();
    await fixture.expire(leased.id);
    await fixture.drain();
    const events = await fixture.events();
    expect(events).toHaveLength(2); // FIFO deduplication suppresses the repeat send within its broker window.
    expect(
      events.filter((event) => event.payload.eventId === leased.id),
    ).toHaveLength(1);
    expect((await rows()).find((row) => row.id === leased.id)?.attempts).toBe(
      2,
    );
  });
  test('independent publisher processes share claims and deliver the complete event ID set', async () => {
    const wallets = await Promise.all(
      Array.from({ length: 6 }, () => fixture.db.open()),
    );
    const original = await rows();
    const children = [child('drain'), child('drain')];
    try {
      for (const process of children) {
        const [stdout, stderr, exit] = await Promise.all([
          new Response(process.stdout).text(),
          new Response(process.stderr).text(),
          process.exited,
        ]);
        expect({ stdout, stderr, exit }).toEqual({
          stdout: '',
          stderr: '',
          exit: 0,
        });
      }
    } finally {
      for (const process of children)
        if (process.exitCode === null) {
          process.kill('SIGKILL');
          await process.exited;
        }
    }
    expect(await pending()).toBe(0);
    const events = await fixture.events();
    expect(events).toHaveLength(12);
    expect(new Set(events.map((event) => event.payload.eventId))).toEqual(
      new Set(original.map((row) => row.id)),
    );
    expect((await rows()).every((row) => row.attempts === 1)).toBe(true);
    for (const wallet of wallets)
      expect(
        (await new MikroOrmReconciliationReader(fixture.db.orm).read(wallet.id))
          ?.consistent,
      ).toBe(true);
  }, 20000);
  for (const mode of ['before-send', 'after-send']) {
    test(`publisher killed ${mode} recovers the same event after lease expiry`, async () => {
      await fixture.db.open();
      const original = await rows();
      const process = child(mode);
      const reader = process.stdout.getReader();
      let eventId: string | undefined;
      try {
        let output = '';
        const decoder = new TextDecoder();
        while (!output.includes('\n')) {
          const chunk = await reader.read();
          if (chunk.done)
            throw new Error('Publisher exited before test boundary');
          output += decoder.decode(chunk.value);
        }
        eventId = (JSON.parse(output.split('\n')[0]!) as { eventId: string })
          .eventId;
        const state = await fixture.db.orm.em
          .fork()
          .findOneOrFail(OutboxSchema, eventId);
        expect(state.claimToken).not.toBeNull();
        expect(state.publishedAt).toBeNull();
      } finally {
        reader.releaseLock();
        process.kill('SIGKILL');
        await process.exited;
      }
      expect(await new Response(process.stderr).text()).toBe('');
      // Advance only the persisted lease deadline in this disposable schema, avoiding a 30s test sleep.
      await fixture.expire(eventId!);
      await fixture.drain();
      expect(await pending()).toBe(0);
      const events = await fixture.events();
      expect(new Set(events.map((event) => event.payload.eventId))).toEqual(
        new Set(original.map((row) => row.id)),
      );
      expect((await rows()).find((row) => row.id === eventId)?.attempts).toBe(
        2,
      );
    }, 15000);
  }
  test('worker exports pending/lag gauges and drains an active send before shutdown', async () => {
    await fixture.db.open();
    const initial = await fixture.store.stats();
    expect(initial.pending).toBe(2);
    expect(initial.lagSeconds).toBeGreaterThan(0);
    let notify!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((resolve) => {
      notify = resolve;
    });
    const finish = new Promise<void>((resolve) => {
      release = resolve;
    });
    const relay = new PublishOutboxService(fixture.store, {
      publish: async (message) => {
        notify();
        await finish;
        await fixture.publisher.publish(message);
      },
    });
    const metrics = new MetricsService();
    const worker = new OutboxPublisherWorker(
      relay,
      fixture.store,
      fixture.config,
      metrics,
    );
    worker.onApplicationBootstrap();
    await entered;
    let stopped = false;
    const stopping = worker.beforeApplicationShutdown().then(() => {
      stopped = true;
    });
    try {
      await delay(25);
      expect(stopped).toBe(false);
    } finally {
      release();
      await stopping;
    }
    expect(metrics.render()).toContain('outbox_events_published_total 1');
    await fixture.drain();
    expect(await fixture.store.stats()).toEqual({ pending: 0, lagSeconds: 0 });
    const resumed = new OutboxPublisherWorker(
      fixture.relay,
      fixture.store,
      fixture.config,
      metrics,
    );
    resumed.onApplicationBootstrap();
    try {
      const deadline = Date.now() + 3000;
      while (
        !metrics.render().includes('outbox_pending_events 0\n') ||
        metrics
          .render()
          .includes('outbox_stats_last_success_timestamp_seconds 0\n')
      ) {
        if (Date.now() > deadline) throw new Error('No metrics snapshot');
        await delay(25);
      }
    } finally {
      await resumed.beforeApplicationShutdown();
    }
    expect(metrics.render()).toContain('outbox_oldest_pending_age_seconds 0');
  });
});
