import { IntegrationEvent } from '../../shared/events/integration-event.js';
import type { OutboxRecord } from './records.js';

export function eventToOutbox<T extends object>(
  event: IntegrationEvent<T>,
  transactionId: string,
): OutboxRecord {
  return {
    id: event.eventId,
    transactionId,
    aggregateId: event.aggregateId,
    eventType: event.eventType,
    eventVersion: event.version,
    payload: event.toJSON(),
    occurredAt: event.occurredAt,
    attempts: 0,
    nextAttemptAt: event.occurredAt,
    claimToken: null,
    claimedUntil: null,
    publishedAt: null,
    lastErrorCode: null,
  };
}
