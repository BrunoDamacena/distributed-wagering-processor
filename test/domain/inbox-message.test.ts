import { expect, test } from 'bun:test';
import {
  InboxMessage,
  InboxOutcome,
} from '../../src/messaging/domain/inbox-message.js';
import { retryVisibility } from '../../src/messaging/application/consumer-policy.js';
import { validateEnvironment } from '../../src/config/environment.js';

const at = new Date('2026-11-17T00:00:00Z');
const identity = {
  consumerName: 'test',
  messageId: 'message',
  payloadHash: 'a'.repeat(64),
};
test('inbox finalization binds its outcome, freezes identity and isolates dates', () => {
  const message = InboxMessage.receive({ ...identity, receivedAt: at });
  expect(message.matchesPayload(identity.payloadHash)).toBe(true);
  message.receivedAt.setFullYear(2000);
  expect(message.receivedAt).toEqual(at);
  message.finalize(InboxOutcome.Accepted, 'transaction', at);
  expect(message.outcome).toBe(InboxOutcome.Accepted);
  message.processedAt!.setFullYear(2000);
  expect(message.processedAt).toEqual(at);
  expect(() =>
    message.finalize(InboxOutcome.Replay, 'transaction', at),
  ).toThrow('INVALID_INBOX_STATE');
  expect(() => {
    Object.assign(message, { messageId: 'another' });
  }).toThrow();
});
test('inbox validates hashes, finalization time and transaction links without partial transitions', () => {
  expect(() =>
    InboxMessage.receive({ ...identity, payloadHash: 'bad', receivedAt: at }),
  ).toThrow('INVALID_PAYLOAD_HASH');
  const message = InboxMessage.receive({ ...identity, receivedAt: at });
  expect(() => message.finalize(InboxOutcome.Accepted, undefined, at)).toThrow(
    'INVALID_INBOX_STATE',
  );
  expect(() =>
    message.finalize(InboxOutcome.Conflict, undefined, new Date(0)),
  ).toThrow('INVALID_TRANSITION_TIME');
  expect(message.processedAt).toBeUndefined();
  message.finalize(InboxOutcome.Conflict, undefined, at);
  expect(message.transactionId).toBeUndefined();
  expect(
    InboxMessage.rehydrate({
      ...identity,
      receivedAt: at,
      processedAt: at,
      outcome: InboxOutcome.Conflict,
    }).outcome,
  ).toBe(InboxOutcome.Conflict);
});
test('queue retry delay is exponential and bounded and the consumer flag is explicit', () => {
  expect([1, 2, 3, 4, 5, 100].map(retryVisibility)).toEqual([
    2, 4, 8, 16, 30, 30,
  ]);
  const env = {
    DATABASE_URL: 'postgresql://test:test@localhost/db',
    AUTH_TOKEN: 'test',
  };
  expect(validateEnvironment(env).SQS_CONSUMER_ENABLED).toBe(true);
  expect(
    validateEnvironment({ ...env, SQS_CONSUMER_ENABLED: 'false' })
      .SQS_CONSUMER_ENABLED,
  ).toBe(false);
  expect(() =>
    validateEnvironment({ ...env, SQS_CONSUMER_ENABLED: 'no' }),
  ).toThrow('SQS_CONSUMER_ENABLED');
});
