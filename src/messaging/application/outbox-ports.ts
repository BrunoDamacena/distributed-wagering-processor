import type { OutboxMessage } from '../domain/outbox-message.js';

export const OUTBOX_STORE = Symbol('OUTBOX_STORE');
export const EVENT_PUBLISHER = Symbol('EVENT_PUBLISHER');
export interface OutboxStore {
  claim(): Promise<OutboxMessage | undefined>;
  markPublished(message: OutboxMessage): Promise<boolean>;
  scheduleRetry(message: OutboxMessage): Promise<boolean>;
  stats(): Promise<{ pending: number; lagSeconds: number }>;
}
export interface EventPublisher {
  publish(message: OutboxMessage): Promise<void>;
}
export enum OutboxFailureCode {
  PublishFailed = 'EVENT_PUBLISH_FAILED',
}
