import 'reflect-metadata';
import { MikroORM } from '@mikro-orm/postgresql';
import { ConfigService } from '@nestjs/config';
import { createOrmOptions } from '../src/database/orm-options.js';
import { SqsClientService } from '../src/infrastructure/sqs-client.service.js';
import { SqsEventPublisher } from '../src/messaging/infrastructure/sqs-event.publisher.js';
import { MikroOrmOutboxStore } from '../src/messaging/infrastructure/mikro-orm-outbox.store.js';
import { PublishOutboxService } from '../src/messaging/application/publish-outbox.service.js';

const orm = await MikroORM.init({
  ...createOrmOptions(process.env.DATABASE_URL ?? ''),
  schema: process.env.TEST_DB_SCHEMA,
  logger: () => undefined,
});
const sqs = new SqsClientService(new ConfigService(process.env));
try {
  const store = new MikroOrmOutboxStore(orm);
  const publisher = new SqsEventPublisher(sqs, new ConfigService(process.env));
  if (process.env.TEST_OUTBOX_MODE === 'drain') {
    const relay = new PublishOutboxService(store, publisher);
    while (await relay.execute()) {
      /* Consume all currently claimable work. */
    }
  } else {
    const claimed = await store.claim();
    if (!claimed) throw new Error('No test event');
    if (process.env.TEST_OUTBOX_MODE === 'after-send')
      await publisher.publish(claimed);
    console.log(JSON.stringify({ eventId: claimed.id }));
    // Parent SIGKILLs here, before send or after send but before database settlement.
    await new Promise<void>(() => {
      setInterval(() => undefined, 1000);
    });
  }
} finally {
  sqs.onApplicationShutdown();
  await orm.close(true);
}
