import 'reflect-metadata';
import { beforeEach, afterEach, describe, expect, test } from 'bun:test';
import { rejects } from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createOutboxFixture } from './outbox-fixture.js';
import { sql } from './financial-fixture.js';
import { createSqsFixture } from './sqs-fixture.js';
import { ProcessWagerService } from '../src/wagering/application/process-wager.service.js';
import { RetryReferenceService } from '../src/wagering/application/retry-reference.service.js';
import { MikroOrmWagerStore } from '../src/wagering/infrastructure/mikro-orm-wager.store.js';
import { WagerTransaction } from '../src/wagering/domain/wager-transaction.js';
import {
  WagerTransactionKind as Kind,
  WagerTransactionStatus as Status,
} from '../src/wagering/domain/wager-types.js';
import {
  WagerSchema,
  OutboxSchema,
  LedgerSchema,
  InboxSchema,
} from '../src/database/persistence/records.js';
import { wagerToRecord } from '../src/database/persistence/domain-mappers.js';
import { eventToOutbox } from '../src/database/persistence/outbox-mapper.js';
import { WagerTransactionPendingReference } from '../src/wagering/domain/events/wager-transaction-pending-reference.js';
import { Money } from '../src/shared/domain/money.js';
import { hashCanonicalPayload } from '../src/shared/domain/canonical-payload.js';
import { TransactionFailureCode } from '../src/shared/domain/transaction-failure-code.js';
import { REFERENCE_TTL_MS } from '../src/wagering/application/reference-retry-policy.js';
import { ReferenceRetryWorker } from '../src/wagering/infrastructure/reference-retry.worker.js';
import { WagerMessageHandler } from '../src/messaging/infrastructure/wager-message.handler.js';
import { MetricsService } from '../src/observability/metrics.service.js';
import { ConfigService } from '@nestjs/config';
import { MikroOrmReconciliationReader } from '../src/wallets/infrastructure/mikro-orm-reconciliation.reader.js';

describe('durable pending-reference recovery with PostgreSQL and SQS events', () => {
  let fixture: Awaited<ReturnType<typeof createOutboxFixture>>;
  let store: MikroOrmWagerStore;
  let processor: ProcessWagerService;
  let retry: RetryReferenceService;
  beforeEach(async () => {
    fixture = await createOutboxFixture();
    store = new MikroOrmWagerStore(fixture.db.orm);
    processor = new ProcessWagerService(store);
    retry = new RetryReferenceService(store);
  }, 15000);
  afterEach(async () => {
    await fixture?.close();
  });
  const command = (
    wallet: { id: string; playerId: string },
    changes: Record<string, unknown> = {},
  ) => ({
    walletId: wallet.id,
    playerId: wallet.playerId,
    providerId: 'reference-test',
    externalTransactionId: randomUUID(),
    idempotencyKey: randomUUID(),
    roundId: 'round',
    gameId: 'game',
    kind: Kind.Refund,
    money: { amount: '25.00', currency: 'BRL' },
    referenceExternalTransactionId: randomUUID(),
    ...changes,
  });
  const submit = (body: object) =>
    processor.execute(body, { correlationId: 'reference-integration' });
  const row = (id: string) =>
    fixture.db.orm.em.fork().findOneOrFail(WagerSchema, id);
  const due = async (id: string) =>
    fixture.db.transaction(async (em) => {
      await sql(
        em,
        "update wager_transactions set next_reference_attempt_at = clock_timestamp() - interval '1 millisecond' where id = ?",
        [id],
      );
    });
  const reference = (
    body: ReturnType<typeof command>,
    changes: Record<string, unknown> = {},
  ) => {
    const { referenceExternalTransactionId, ...fields } = body;
    return submit({
      ...fields,
      kind: Kind.Bet,
      externalTransactionId: referenceExternalTransactionId,
      idempotencyKey: randomUUID(),
      ...changes,
    });
  };
  const check = async (walletId: string, balance: string) => {
    const report = await new MikroOrmReconciliationReader(fixture.db.orm).read(
      walletId,
    );
    expect(report?.consistent).toBe(true);
    expect(report?.storedBalance).toBe(balance);
  };
  const seedExpired = async (wallet: { id: string; playerId: string }) => {
    const body = command(wallet);
    const createdAt = new Date(Date.now() - REFERENCE_TTL_MS - 1000);
    const money = Money.from(body.money);
    const { idempotencyKey: _idempotencyKey, ...business } = body;
    const transaction = WagerTransaction.create({
      ...body,
      id: randomUUID(),
      createdAt,
      money,
      payloadHash: hashCanonicalPayload({
        ...business,
        money: { ...money.toJSON() },
      }),
    });
    transaction.markPendingReference();
    const expires = new Date(createdAt.getTime() + REFERENCE_TTL_MS);
    await fixture.db.transaction(async (em) => {
      await em.insert(
        WagerSchema,
        wagerToRecord(transaction, {
          correlationId: 'expired-reference',
          updatedAt: createdAt,
          referenceAttempts: 2,
          referenceExpiresAt: expires,
          nextReferenceAttemptAt: new Date(Date.now() + 60000),
        }),
      );
      await em.insert(
        OutboxSchema,
        eventToOutbox(
          WagerTransactionPendingReference.from(transaction, {
            eventId: randomUUID(),
            correlationId: 'expired-reference',
            occurredAt: createdAt,
          }),
          transaction.id,
        ),
      );
    });
    return { body, id: transaction.id, expires };
  };

  for (const kind of [Kind.Refund, Kind.Rollback, Kind.Win]) {
    test(`${kind} received before BET resumes the same transaction and publishes its terminal events`, async () => {
      const wallet = await fixture.db.open();
      const body = command(wallet, {
        kind,
        money: {
          amount: kind === Kind.Win ? '10.00' : '25.00',
          currency: 'BRL',
        },
      });
      const accepted = await submit(body);
      expect(accepted.status).toBe(Status.PendingReference);
      const original = await row(accepted.transactionId);
      const bet = await reference(body, {
        money: { amount: '25.00', currency: 'BRL' },
      });
      await due(accepted.transactionId);
      expect((await retry.execute())?.status).toBe(Status.Processed);
      const processed = await row(accepted.transactionId);
      expect(processed.referenceTransactionId).toBe(bet.transactionId);
      expect(processed.payloadHash).toBe(original.payloadHash);
      expect(processed.referenceAttempts).toBe(1);
      expect(processed.referenceExpiresAt).toEqual(original.referenceExpiresAt);
      expect(processed.nextReferenceAttemptAt).toBeNull();
      expect((await submit(body)).idempotentReplay).toBe(true);
      expect(await retry.execute()).toBeUndefined();
      await check(wallet.id, kind === Kind.Win ? '85.00' : '100.00');
      await fixture.drain();
      const events = (await fixture.events()).filter(
        (event) =>
          (event.payload.data as { transactionId: string }).transactionId ===
          processed.id,
      );
      expect(
        events
          .map((event) => event.payload.eventType)
          .sort((a, b) => String(a).localeCompare(String(b))),
      ).toEqual([
        'WagerTransactionPendingReference',
        'WagerTransactionProcessed',
        'WalletBalanceChanged',
      ]);
    });
  }
  test('missing references persist exponential backoff without another pending event or replay-driven retry', async () => {
    const wallet = await fixture.db.open();
    const body = command(wallet);
    const accepted = await submit(body);
    const original = await row(accepted.transactionId);
    for (const wait of [2000, 4000]) {
      await due(accepted.transactionId);
      expect((await retry.execute())?.status).toBe(Status.PendingReference);
      const state = await row(accepted.transactionId);
      expect(
        state.nextReferenceAttemptAt!.getTime() - state.updatedAt.getTime(),
      ).toBe(wait);
      expect(state.referenceExpiresAt).toEqual(original.referenceExpiresAt);
      await submit(body);
      expect((await row(state.id)).referenceAttempts).toBe(
        state.referenceAttempts,
      );
    }
    expect(
      await fixture.db.orm.em
        .fork()
        .count(OutboxSchema, { transactionId: accepted.transactionId }),
    ).toBe(1);
    await check(wallet.id, '100.00');
  });
  test('TTL wins over a late reference and clears scheduling while preserving audit and reversal availability', async () => {
    const wallet = await fixture.db.open();
    const expired = await seedExpired(wallet);
    await reference(expired.body);
    const result = await retry.execute();
    expect(result?.failureCode).toBe(TransactionFailureCode.ReferenceExpired);
    const state = await row(expired.id);
    expect(state.status).toBe(Status.Rejected);
    expect(state.referenceAttempts).toBe(3);
    expect(state.referenceExpiresAt).toEqual(expired.expires);
    expect(state.nextReferenceAttemptAt).toBeNull();
    expect(
      await fixture.db.orm.em
        .fork()
        .count(LedgerSchema, { transactionId: state.id }),
    ).toBe(0);
    expect(
      await fixture.db.orm.em.fork().count(OutboxSchema, {
        transactionId: state.id,
        eventType: 'WagerTransactionRejected',
      }),
    ).toBe(1);
    expect((await submit(expired.body)).failureCode).toBe(
      TransactionFailureCode.ReferenceExpired,
    );
    await check(wallet.id, '75.00');
    expect(
      (
        await submit({
          ...expired.body,
          externalTransactionId: randomUUID(),
          idempotencyKey: randomUUID(),
        })
      ).status,
    ).toBe(Status.Processed);
    await check(wallet.id, '100.00');
  });
  test('a never-arriving reference expires and its rejection event reaches the event FIFO', async () => {
    const wallet = await fixture.db.open();
    await seedExpired(wallet);
    expect((await retry.execute())?.failureCode).toBe(
      TransactionFailureCode.ReferenceExpired,
    );
    await fixture.drain();
    const events = await fixture.events();
    const rejected = events.find(
      (event) => event.payload.eventType === 'WagerTransactionRejected',
    );
    expect(rejected).toMatchObject({
      payload: { data: { failureCode: 'REFERENCE_EXPIRED' } },
    });
    await check(wallet.id, '100.00');
  });
  test('later invalid context, amount, kind and rejected references become terminal business rejections', async () => {
    for (const [changes, code] of [
      [
        { roundId: 'another-round' },
        TransactionFailureCode.ReferenceContextMismatch,
      ],
      [
        { money: { amount: '10.00', currency: 'BRL' } },
        TransactionFailureCode.ReferenceAmountMismatch,
      ],
      [{ kind: Kind.Win }, TransactionFailureCode.InvalidReferenceKind],
      [
        { money: { amount: '1000.00', currency: 'BRL' } },
        TransactionFailureCode.ReferenceNotProcessed,
      ],
    ] as const) {
      const wallet = await fixture.db.open();
      const body = command(wallet);
      const accepted = await submit(body);
      await reference(body, changes);
      await due(accepted.transactionId);
      expect((await retry.execute())?.failureCode).toBe(code);
      expect((await row(accepted.transactionId)).status).toBe(Status.Rejected);
    }
  });
  test('concurrent workers enforce one successful reversal slot and skip locked wallets', async () => {
    const wallet = await fixture.db.open();
    const first = command(wallet);
    const second = {
      ...first,
      externalTransactionId: randomUUID(),
      idempotencyKey: randomUUID(),
    };
    const a = await submit(first);
    const b = await submit(second);
    await reference(first);
    await due(a.transactionId);
    await due(b.transactionId);
    await Promise.all(
      Array.from({ length: 8 }, () =>
        new RetryReferenceService(
          new MikroOrmWagerStore(fixture.db.orm),
        ).execute(),
      ),
    );
    while (await retry.execute()) {
      /* Finish work skipped while another worker held this wallet. */
    }
    const states = await Promise.all([
      row(a.transactionId),
      row(b.transactionId),
    ]);
    expect(states.map((item) => item.status).sort()).toEqual(
      [Status.Processed, Status.Rejected].sort(),
    );
    expect(
      states.find((item) => item.status === Status.Rejected)?.failureCode,
    ).toBe(TransactionFailureCode.ReferenceAlreadyReversed);
    await check(wallet.id, '100.00');
    const waiting = await submit(command(wallet));
    await due(waiting.transactionId);
    const other = await fixture.db.open();
    const body = command(other);
    const pending = await submit(body);
    await reference(body);
    await due(pending.transactionId);
    await fixture.db.transaction(async (em) => {
      await sql(em, 'select id from wallets where id = ? for update', [
        wallet.id,
      ]);
      expect((await retry.execute())?.transactionId).toBe(
        pending.transactionId,
      );
    });
    await check(other.id, '100.00');
  });
  test('SQS pending acceptance is acknowledged once; retry leaves its finalized inbox unchanged', async () => {
    const sqs = await createSqsFixture();
    try {
      const wallet = await fixture.db.open();
      const body = command(wallet);
      const messageId = randomUUID();
      await sqs.send(
        {
          messageId,
          type: 'WagerTransactionRequested',
          occurredAt: new Date().toISOString(),
          data: body,
        },
        wallet.id,
      );
      const delivery = await sqs.queue.receive(AbortSignal.timeout(5000));
      await new WagerMessageHandler(
        processor,
        sqs.queue,
        new MetricsService(),
      ).handle(delivery!);
      const original = await fixture.db.orm.em
        .fork()
        .findOneOrFail(InboxSchema, { messageId });
      await reference(body);
      await due(original.transactionId!);
      await retry.execute();
      expect(
        await fixture.db.orm.em
          .fork()
          .findOneOrFail(InboxSchema, { messageId }),
      ).toEqual(original);
      expect(await sqs.sourceMessages()).toHaveLength(0);
      await check(wallet.id, '100.00');
    } finally {
      await sqs.close();
    }
  });
  test('event-write failure rolls back a retry and its schedule; recovery commits once', async () => {
    const wallet = await fixture.db.open();
    const body = command(wallet);
    const pending = await submit(body);
    await reference(body);
    await due(pending.transactionId);
    const before = await row(pending.transactionId);
    await fixture.db.transaction(async (em) => {
      await sql(
        em,
        `create function fail_reference_event() returns trigger language plpgsql as $$ begin
        if new.transaction_id = '${pending.transactionId}' and new.event_type = 'WagerTransactionProcessed'
        then raise exception 'TEST_RETRY_EVENT_FAILURE' using errcode='23514'; end if; return new; end $$`,
      );
      await sql(
        em,
        'create trigger fail_reference_event before insert on outbox_messages for each row execute function fail_reference_event()',
      );
    });
    await rejects(() => retry.execute());
    expect(await row(pending.transactionId)).toEqual(before);
    await check(wallet.id, '75.00');
    await fixture.db.transaction(async (em) => {
      await sql(em, 'drop trigger fail_reference_event on outbox_messages');
    });
    expect((await retry.execute())?.status).toBe(Status.Processed);
    expect((await row(pending.transactionId)).referenceAttempts).toBe(1);
    await check(wallet.id, '100.00');
  });
  test('three independent processes recover due work from the database after restart', async () => {
    const wallets = await Promise.all(
      Array.from({ length: 3 }, () => fixture.db.open()),
    );
    for (const wallet of wallets) {
      const body = command(wallet);
      const pending = await submit(body);
      await reference(body);
      await due(pending.transactionId);
    }
    const children = Array.from({ length: 3 }, () =>
      Bun.spawn(
        [
          process.execPath,
          resolve(import.meta.dirname, 'reference-process-worker.js'),
        ],
        {
          env: {
            ...process.env,
            TEST_DB_SCHEMA: fixture.db.schema,
            TEST_REFERENCE_MODE: 'drain',
          },
          stdout: 'pipe',
          stderr: 'pipe',
        },
      ),
    );
    try {
      for (const child of children) {
        const [stdout, stderr, exit] = await Promise.all([
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
          child.exited,
        ]);
        expect({ stdout, stderr, exit }).toEqual({
          stdout: '',
          stderr: '',
          exit: 0,
        });
      }
    } finally {
      for (const child of children)
        if (child.exitCode === null) {
          child.kill('SIGKILL');
          await child.exited;
        }
    }
    expect(
      await fixture.db.orm.em
        .fork()
        .count(WagerSchema, { status: Status.PendingReference }),
    ).toBe(0);
    for (const wallet of wallets) await check(wallet.id, '100.00');
  }, 20000);
  for (const mode of ['before-commit', 'after-commit']) {
    test(`reference worker killed ${mode} recovers without duplicate financial effects`, async () => {
      const wallet = await fixture.db.open();
      const body = command(wallet);
      const pending = await submit(body);
      await reference(body);
      await due(pending.transactionId);
      const child = Bun.spawn(
        [
          process.execPath,
          resolve(import.meta.dirname, 'reference-process-worker.js'),
        ],
        {
          env: {
            ...process.env,
            TEST_DB_SCHEMA: fixture.db.schema,
            TEST_REFERENCE_MODE: mode,
          },
          stdout: 'pipe',
          stderr: 'pipe',
        },
      );
      const reader = child.stdout.getReader();
      try {
        let output = '';
        const decoder = new TextDecoder();
        while (!output.includes('\n')) {
          const chunk = await reader.read();
          if (chunk.done)
            throw new Error('Reference worker exited before test boundary');
          output += decoder.decode(chunk.value);
        }
        expect(
          (JSON.parse(output.split('\n')[0]!) as { transactionId: string })
            .transactionId,
        ).toBe(pending.transactionId);
        expect((await row(pending.transactionId)).status).toBe(
          mode === 'before-commit' ? Status.PendingReference : Status.Processed,
        );
      } finally {
        reader.releaseLock();
        child.kill('SIGKILL');
        await child.exited;
      }
      expect(await new Response(child.stderr).text()).toBe('');
      if (mode === 'before-commit') {
        const deadline = Date.now() + 5000;
        while (!(await retry.execute())) {
          if (Date.now() > deadline)
            throw new Error('Rolled-back reference did not become available');
          await delay(20);
        }
      } else expect(await retry.execute()).toBeUndefined();
      expect((await row(pending.transactionId)).referenceAttempts).toBe(1);
      expect(
        await fixture.db.orm.em
          .fork()
          .count(LedgerSchema, { transactionId: pending.transactionId }),
      ).toBe(1);
      expect(
        await fixture.db.orm.em
          .fork()
          .count(OutboxSchema, { transactionId: pending.transactionId }),
      ).toBe(3);
      await check(wallet.id, '100.00');
    }, 15000);
  }
  test('reference worker drains an active database transaction and records committed outcomes', async () => {
    const wallet = await fixture.db.open();
    const body = command(wallet);
    const pending = await submit(body);
    await reference(body);
    await due(pending.transactionId);
    let notify!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((resolve) => {
      notify = resolve;
    });
    const finish = new Promise<void>((resolve) => {
      release = resolve;
    });
    const paused = new RetryReferenceService({
      withDueReference: (work) =>
        store.withDueReference(async (context) => {
          const result = await work(context);
          notify();
          await finish;
          return result;
        }),
    });
    const metrics = new MetricsService();
    const worker = new ReferenceRetryWorker(
      paused,
      new ConfigService({ REFERENCE_RETRY_ENABLED: true }),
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
      expect((await row(pending.transactionId)).status).toBe(
        Status.PendingReference,
      );
    } finally {
      release();
      await stopping;
    }
    expect(metrics.render()).toContain('reference_retry_attempts_total 1');
    expect(metrics.render()).toContain('reference_retry_processed_total 1');
    expect((await row(pending.transactionId)).status).toBe(Status.Processed);
    await check(wallet.id, '100.00');
  });
  test('expiry-code migration reverses on empty data and refuses to rewrite terminal expiry history', async () => {
    await fixture.db.orm.migrator.down();
    expect(await fixture.db.orm.migrator.getExecuted()).toHaveLength(2);
    await fixture.db.orm.migrator.up();
    const wallet = await fixture.db.open();
    const expired = await seedExpired(wallet);
    await retry.execute();
    await rejects(() => fixture.db.orm.migrator.down());
    expect(await fixture.db.orm.migrator.getExecuted()).toHaveLength(3);
    expect((await row(expired.id)).failureCode).toBe(
      TransactionFailureCode.ReferenceExpired,
    );
  });
});
