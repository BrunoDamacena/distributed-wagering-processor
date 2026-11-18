import type { OutboxStore, EventPublisher } from './outbox-ports.js';

export class PublishOutboxService {
  constructor(
    private readonly store: OutboxStore,
    private readonly publisher: EventPublisher,
  ) {}
  async execute() {
    const message = await this.store.claim();
    if (!message) return undefined;
    try {
      await this.publisher.publish(message);
    } catch {
      const retained = await this.store.scheduleRetry(message);
      return { message, outcome: retained ? 'retry' : 'lease-lost' } as const;
    }
    // A send acknowledgement is not a database acknowledgement. If this write fails,
    // leave the lease recoverable; do not misclassify it as a transport failure.
    const completed = await this.store.markPublished(message);
    return {
      message,
      outcome: completed ? 'published' : 'lease-lost',
    } as const;
  }
}
