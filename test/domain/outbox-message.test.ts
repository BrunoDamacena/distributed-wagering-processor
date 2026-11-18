import { expect, test } from 'bun:test';
import { IntegrationEvent } from '../../src/shared/events/integration-event.js';
import { OutboxMessage } from '../../src/messaging/domain/outbox-message.js';
import { outboxRetryDelay } from '../../src/messaging/domain/outbox-policy.js';
import { validateEnvironment } from '../../src/config/environment.js';

const at = new Date('2026-11-17T00:00:00Z');
class TestEvent extends IntegrationEvent<{
  transactionId: string;
  money: { amount: string; currency: string };
}> {
  readonly eventType = 'WagerTransactionProcessed';
  readonly version = 1;
  constructor() {
    super({
      eventId: 'event',
      aggregateId: 'wallet',
      correlationId: 'unit',
      occurredAt: at,
      data: {
        transactionId: 'transaction',
        money: { amount: '25.00', currency: 'BRL' },
      },
    });
  }
}
const message = () => OutboxMessage.enqueue(new TestEvent(), 'transaction');
test('outbox payload, identity and dates remain isolated across snapshots and transitions', () => {
  const item = message();
  const state = item.snapshot();
  state.payload.eventId = 'changed';
  state.occurredAt.setFullYear(2000);
  item.payload.eventId = 'also-changed';
  expect(item.snapshot().payload.eventId).toBe('event');
  expect(item.snapshot().occurredAt).toEqual(at);
  item.claim('first', at, 30000);
  expect(item.attempts).toBe(1);
  item.markPublished('first', new Date(at.getTime() + 1));
  expect(item.snapshot().claimToken).toBeNull();
  expect(item.snapshot().publishedAt).toEqual(new Date(at.getTime() + 1));
  expect(() => item.claim('next', at, 30000)).toThrow('INVALID_OUTBOX_STATE');
});
test('outbox fences stale tokens and expired leases; retries retain identity with exponential backoff', () => {
  const item = message();
  item.claim('first', at, 30000);
  expect(() => item.markPublished('wrong', at)).toThrow('INVALID_OUTBOX_STATE');
  expect(() =>
    item.scheduleRetry('first', new Date(at.getTime() + 30000), 'FAILED'),
  ).toThrow('INVALID_OUTBOX_STATE');
  item.scheduleRetry('first', at, 'FAILED');
  expect(item.snapshot().nextAttemptAt).toEqual(new Date(at.getTime() + 1000));
  expect(() => item.claim('next', at, 30000)).toThrow('INVALID_OUTBOX_STATE');
  item.claim('next', new Date(at.getTime() + 1000), 30000);
  expect(item.attempts).toBe(2);
  expect(item.id).toBe('event');
  expect(item.snapshot().payload).toEqual(new TestEvent().toJSON());
  expect([1, 2, 3, 6, 7, 10000].map(outboxRetryDelay)).toEqual([
    1000, 2000, 4000, 32000, 60000, 60000,
  ]);
});
test('expired claims can be reclaimed and publisher enablement is validated', () => {
  const item = message();
  item.claim('first', at, 1000);
  item.claim('second', new Date(at.getTime() + 1000), 1000);
  expect(item.ownsLease('first', new Date(at.getTime() + 1001))).toBe(false);
  expect(item.ownsLease('second', new Date(at.getTime() + 1001))).toBe(true);
  const env = {
    AUTH_TOKEN: 'test',
    DATABASE_URL: 'postgresql://test:test@localhost/test',
  };
  expect(validateEnvironment(env).OUTBOX_PUBLISHER_ENABLED).toBe(true);
  expect(
    validateEnvironment({ ...env, OUTBOX_PUBLISHER_ENABLED: 'false' })
      .OUTBOX_PUBLISHER_ENABLED,
  ).toBe(false);
  expect(() =>
    validateEnvironment({ ...env, OUTBOX_PUBLISHER_ENABLED: 'invalid' }),
  ).toThrow('OUTBOX_PUBLISHER_ENABLED');
});
