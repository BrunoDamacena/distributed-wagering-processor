import 'reflect-metadata';
import { MikroORM } from '@mikro-orm/postgresql';
import { ConfigService } from '@nestjs/config';
import { createOrmOptions } from '../src/database/orm-options.js';
import { SqsClientService } from '../src/infrastructure/sqs-client.service.js';
import { SqsRequestQueue } from '../src/messaging/infrastructure/sqs-request-queue.js';
import { ProcessWagerService } from '../src/wagering/application/process-wager.service.js';
import { MikroOrmWagerStore } from '../src/wagering/infrastructure/mikro-orm-wager.store.js';
import { REQUEST_CONSUMER_NAME } from '../src/messaging/application/consumer-policy.js';
import { requestEnvelopeSchema } from '../src/messaging/application/request-envelope.js';

const orm = await MikroORM.init({
  ...createOrmOptions(process.env.DATABASE_URL ?? ''),
  schema: process.env.TEST_DB_SCHEMA,
  logger: () => undefined,
});
const sqs = new SqsClientService(new ConfigService(process.env));
try {
  const queue = new SqsRequestQueue(sqs, new ConfigService(process.env));
  const delivery = await queue.receive(AbortSignal.timeout(10000));
  if (!delivery) throw new Error('No test delivery');
  const envelope = requestEnvelopeSchema.parse(JSON.parse(delivery.body));
  await new ProcessWagerService(new MikroOrmWagerStore(orm)).execute(
    envelope.data,
    {
      correlationId: 'crash-after-commit',
      delivery: {
        consumerName: REQUEST_CONSUMER_NAME,
        messageId: envelope.messageId,
      },
    },
  );
  console.log(
    JSON.stringify({
      receiptHandle: delivery.receiptHandle,
      brokerMessageId: delivery.brokerMessageId,
    }),
  );
  // Parent kills this process here, after commit and before any acknowledgement.
  await new Promise<void>(() => {
    setInterval(() => undefined, 1000);
  });
} finally {
  await orm.close(true);
  sqs.onApplicationShutdown();
}
