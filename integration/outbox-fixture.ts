import { ConfigService } from '@nestjs/config';
import {
  CreateQueueCommand,
  DeleteQueueCommand,
  ReceiveMessageCommand,
  DeleteMessageCommand,
} from '@aws-sdk/client-sqs';
import { randomUUID } from 'node:crypto';
import { createFinancialFixture, sql } from './financial-fixture.js';
import { SqsClientService } from '../src/infrastructure/sqs-client.service.js';
import { SqsEventPublisher } from '../src/messaging/infrastructure/sqs-event.publisher.js';
import { MikroOrmOutboxStore } from '../src/messaging/infrastructure/mikro-orm-outbox.store.js';
import { PublishOutboxService } from '../src/messaging/application/publish-outbox.service.js';

export async function createOutboxFixture() {
  const db = await createFinancialFixture();
  const config = new ConfigService({
    AWS_REGION: process.env.AWS_REGION ?? 'us-east-1',
    SQS_ENDPOINT: process.env.SQS_ENDPOINT ?? 'http://localhost:4566',
    SQS_EVENT_QUEUE_NAME: `test-events-${randomUUID()}.fifo`,
    OUTBOX_PUBLISHER_ENABLED: true,
  });
  const sqs = new SqsClientService(config);
  let url: string;
  try {
    const created = await sqs.client.send(
      new CreateQueueCommand({
        QueueName: config.getOrThrow('SQS_EVENT_QUEUE_NAME'),
        Attributes: { FifoQueue: 'true', ContentBasedDeduplication: 'false' },
      }),
    );
    url = created.QueueUrl!;
  } catch (error) {
    sqs.onApplicationShutdown();
    await db.close();
    throw error;
  }
  const store = new MikroOrmOutboxStore(db.orm);
  const publisher = new SqsEventPublisher(sqs, config);
  const relay = new PublishOutboxService(store, publisher);
  return {
    db,
    config,
    sqs,
    url,
    store,
    publisher,
    relay,
    async drain() {
      for (let n = 0; n < 1000; n++) {
        if (!(await relay.execute())) return;
      }
      throw new Error('Outbox did not drain');
    },
    async expire(id: string) {
      await db.transaction(async (em) => {
        await sql(
          em,
          "update outbox_messages set claimed_until = clock_timestamp() - interval '1 second' where id = ?",
          [id],
        );
      });
    },
    async makeDue(id: string) {
      await db.transaction(async (em) => {
        await sql(
          em,
          "update outbox_messages set next_attempt_at = clock_timestamp() - interval '1 second' where id = ?",
          [id],
        );
      });
    },
    async events() {
      const result: Array<{
        payload: Record<string, unknown>;
        group: string | undefined;
      }> = [];
      for (let n = 0; n < 100; n++) {
        const response = await sqs.client.send(
          new ReceiveMessageCommand({
            QueueUrl: url,
            WaitTimeSeconds: 1,
            MaxNumberOfMessages: 10,
            MessageSystemAttributeNames: ['MessageGroupId'],
          }),
        );
        if (!response.Messages?.length) return result;
        for (const message of response.Messages) {
          result.push({
            payload: JSON.parse(message.Body!) as Record<string, unknown>,
            group: message.Attributes?.MessageGroupId,
          });
          await sqs.client.send(
            new DeleteMessageCommand({
              QueueUrl: url,
              ReceiptHandle: message.ReceiptHandle,
            }),
          );
        }
      }
      throw new Error('Event queue did not drain');
    },
    async close() {
      try {
        await sqs.client.send(new DeleteQueueCommand({ QueueUrl: url }));
      } finally {
        sqs.onApplicationShutdown();
        await db.close();
      }
    },
  };
}
