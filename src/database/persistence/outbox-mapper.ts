import { OutboxMessage } from '../../messaging/domain/outbox-message.js';
import type { IntegrationEvent } from '../../shared/events/integration-event.js';
import type { OutboxRecord } from './records.js';

export function eventToOutbox<T extends object>(
  event: IntegrationEvent<T>,
  transactionId: string,
): OutboxRecord {
  return OutboxMessage.enqueue(event, transactionId).snapshot();
}
