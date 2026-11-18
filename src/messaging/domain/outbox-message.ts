import type { IntegrationEvent } from '../../shared/events/integration-event.js';
import { DomainError } from '../../shared/domain/domain-error.js';
import { DomainErrorCode } from '../../shared/domain/domain-error-code.js';
import { assertIdentifier, copyDate } from '../../shared/domain/validation.js';
import { outboxRetryDelay } from './outbox-policy.js';

export interface OutboxState {
  id: string;
  transactionId: string;
  aggregateId: string;
  eventType: string;
  eventVersion: number;
  payload: Record<string, unknown>;
  occurredAt: Date;
  attempts: number;
  nextAttemptAt: Date;
  claimToken: string | null;
  claimedUntil: Date | null;
  publishedAt: Date | null;
  lastErrorCode: string | null;
}

export class OutboxMessage {
  #state: OutboxState;
  private constructor(state: OutboxState) {
    this.#state = Object.freeze(structuredClone(state));
    Object.freeze(this);
  }
  static enqueue<T extends object>(
    event: IntegrationEvent<T>,
    transactionId: string,
  ): OutboxMessage {
    assertIdentifier(event.eventId);
    assertIdentifier(event.aggregateId);
    assertIdentifier(transactionId);
    return new OutboxMessage({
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
    });
  }
  static rehydrate(state: OutboxState): OutboxMessage {
    return new OutboxMessage(state);
  }
  snapshot(): OutboxState {
    return structuredClone(this.#state);
  }
  get id() {
    return this.#state.id;
  }
  get aggregateId() {
    return this.#state.aggregateId;
  }
  get transactionId() {
    return this.#state.transactionId;
  }
  get eventType() {
    return this.#state.eventType;
  }
  get payload() {
    return structuredClone(this.#state.payload);
  }
  get claimToken() {
    return this.#state.claimToken;
  }
  get attempts() {
    return this.#state.attempts;
  }
  ownsLease(token: string, now: Date): boolean {
    return (
      !this.#state.publishedAt &&
      this.claimToken === token &&
      this.#state.claimedUntil !== null &&
      this.#state.claimedUntil > now
    );
  }
  claim(token: string, now: Date, leaseMs: number): void {
    const at = copyDate(now);
    assertIdentifier(token);
    if (
      !Number.isSafeInteger(leaseMs) ||
      leaseMs <= 0 ||
      this.#state.publishedAt ||
      this.#state.nextAttemptAt > at ||
      (this.#state.claimedUntil && this.#state.claimedUntil > at)
    )
      throw new DomainError(DomainErrorCode.InvalidOutboxState);
    const claimedUntil = copyDate(new Date(at.getTime() + leaseMs));
    this.#state = Object.freeze({
      ...this.#state,
      claimToken: token,
      claimedUntil,
      attempts: this.attempts + 1,
    });
  }
  markPublished(token: string, now: Date): void {
    this.assertLease(token, now);
    this.#state = Object.freeze({
      ...this.#state,
      publishedAt: copyDate(now),
      claimToken: null,
      claimedUntil: null,
      lastErrorCode: null,
    });
  }
  scheduleRetry(token: string, now: Date, code: string): void {
    this.assertLease(token, now);
    assertIdentifier(code);
    this.#state = Object.freeze({
      ...this.#state,
      nextAttemptAt: new Date(now.getTime() + outboxRetryDelay(this.attempts)),
      claimToken: null,
      claimedUntil: null,
      lastErrorCode: code,
    });
  }
  private assertLease(token: string, now: Date): void {
    copyDate(now);
    if (!this.ownsLease(token, now))
      throw new DomainError(DomainErrorCode.InvalidOutboxState);
  }
}
