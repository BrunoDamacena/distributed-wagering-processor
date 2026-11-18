import { DomainError } from '../../shared/domain/domain-error.js';
import { DomainErrorCode } from '../../shared/domain/domain-error-code.js';
import { assertIdentifier, copyDate } from '../../shared/domain/validation.js';

export const InboxOutcome = {
  Accepted: 'ACCEPTED',
  Replay: 'REPLAY',
  Conflict: 'CONFLICT',
} as const;
export type InboxOutcome = (typeof InboxOutcome)[keyof typeof InboxOutcome];
export interface InboxIdentity {
  consumerName: string;
  messageId: string;
  payloadHash: string;
}
interface InboxState extends InboxIdentity {
  receivedAt: Date;
  processedAt?: Date;
  transactionId?: string;
  outcome?: InboxOutcome;
}
export class InboxMessage {
  #state: InboxState;
  private constructor(state: InboxState) {
    this.#state = Object.freeze({
      ...state,
      receivedAt: copyDate(state.receivedAt),
      processedAt: state.processedAt && copyDate(state.processedAt),
    });
    Object.freeze(this);
  }
  static receive(input: InboxIdentity & { receivedAt: Date }): InboxMessage {
    assertIdentifier(input.consumerName);
    assertIdentifier(input.messageId);
    if (!/^[a-f0-9]{64}$/.test(input.payloadHash))
      throw new DomainError(DomainErrorCode.InvalidPayloadHash);
    return new InboxMessage(input);
  }
  static rehydrate(state: InboxState): InboxMessage {
    return new InboxMessage(state);
  }
  get consumerName() {
    return this.#state.consumerName;
  }
  get messageId() {
    return this.#state.messageId;
  }
  get payloadHash() {
    return this.#state.payloadHash;
  }
  get receivedAt() {
    return copyDate(this.#state.receivedAt);
  }
  get processedAt() {
    return this.#state.processedAt && copyDate(this.#state.processedAt);
  }
  get transactionId() {
    return this.#state.transactionId;
  }
  get outcome() {
    return this.#state.outcome;
  }
  matchesPayload(hash: string): boolean {
    return this.payloadHash === hash;
  }
  finalize(
    outcome: InboxOutcome,
    transactionId: string | undefined,
    at: Date,
  ): void {
    if (
      this.processedAt ||
      !Object.values(InboxOutcome).includes(outcome) ||
      (outcome !== InboxOutcome.Conflict && !transactionId)
    )
      throw new DomainError(DomainErrorCode.InvalidInboxState);
    if (transactionId) assertIdentifier(transactionId);
    const processedAt = copyDate(at);
    if (processedAt < this.receivedAt)
      throw new DomainError(DomainErrorCode.InvalidTransitionTime);
    this.#state = Object.freeze({
      ...this.#state,
      outcome,
      transactionId,
      processedAt,
    });
  }
}
