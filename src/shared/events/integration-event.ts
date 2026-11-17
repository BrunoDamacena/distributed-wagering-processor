export interface EventContext {
  eventId: string;
  correlationId: string;
  causationId?: string;
  occurredAt: Date;
}
interface IntegrationEventProps<T> extends EventContext {
  aggregateId: string;
  data: T;
}

function freezeDeep<T>(value: T): Readonly<T> {
  if (value !== null && typeof value === 'object') {
    for (const child of Object.values(value)) freezeDeep(child);
    Object.freeze(value);
  }
  return value;
}

/** Concrete events expose JSON DTOs, never domain Money instances. */
export abstract class IntegrationEvent<T extends object> {
  abstract readonly eventType: string;
  abstract readonly version: number;
  readonly #props: IntegrationEventProps<T>;
  protected constructor(props: IntegrationEventProps<T>) {
    this.#props = Object.freeze({
      ...props,
      occurredAt: new Date(props.occurredAt),
      data: freezeDeep(structuredClone(props.data)),
    });
  }
  get eventId() {
    return this.#props.eventId;
  }
  get aggregateId() {
    return this.#props.aggregateId;
  }
  get correlationId() {
    return this.#props.correlationId;
  }
  get causationId() {
    return this.#props.causationId;
  }
  get occurredAt() {
    return new Date(this.#props.occurredAt);
  }
  get data(): Readonly<T> {
    return this.#props.data;
  }
  toJSON() {
    return {
      eventId: this.eventId,
      eventType: this.eventType,
      aggregateId: this.aggregateId,
      correlationId: this.correlationId,
      ...(this.causationId ? { causationId: this.causationId } : {}),
      occurredAt: this.occurredAt.toISOString(),
      version: this.version,
      data: structuredClone(this.#props.data),
    };
  }
}
