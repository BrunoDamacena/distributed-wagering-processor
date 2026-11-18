import type { Provider } from '@nestjs/common';
import {
  OUTBOX_STORE,
  EVENT_PUBLISHER,
  type OutboxStore,
  type EventPublisher,
} from './application/outbox-ports.js';
import { PublishOutboxService } from './application/publish-outbox.service.js';
import { MikroOrmOutboxStore } from './infrastructure/mikro-orm-outbox.store.js';
import { SqsEventPublisher } from './infrastructure/sqs-event.publisher.js';
import { OutboxPublisherWorker } from './infrastructure/outbox-publisher.worker.js';

export const outboxProviders: Provider[] = [
  MikroOrmOutboxStore,
  SqsEventPublisher,
  { provide: OUTBOX_STORE, useExisting: MikroOrmOutboxStore },
  { provide: EVENT_PUBLISHER, useExisting: SqsEventPublisher },
  {
    provide: PublishOutboxService,
    useFactory: (store: OutboxStore, publisher: EventPublisher) =>
      new PublishOutboxService(store, publisher),
    inject: [OUTBOX_STORE, EVENT_PUBLISHER],
  },
  OutboxPublisherWorker,
];
