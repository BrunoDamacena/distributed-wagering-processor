import { ConfigService } from '@nestjs/config';
import {
  CreateQueueCommand,
  GetQueueAttributesCommand,
  DeleteQueueCommand,
  SendMessageCommand,
  ReceiveMessageCommand,
} from '@aws-sdk/client-sqs';
import { randomUUID } from 'node:crypto';
import { SqsClientService } from '../src/infrastructure/sqs-client.service.js';
import { SqsRequestQueue } from '../src/messaging/infrastructure/sqs-request-queue.js';

export async function createSqsFixture() {
  const suffix = randomUUID();
  const config = new ConfigService({
    AWS_REGION: process.env.AWS_REGION ?? 'us-east-1',
    SQS_ENDPOINT: process.env.SQS_ENDPOINT ?? 'http://localhost:4566',
    SQS_REQUEST_QUEUE_NAME: `test-requests-${suffix}.fifo`,
    SQS_DLQ_NAME: `test-dlq-${suffix}.fifo`,
    SQS_CONSUMER_ENABLED: true,
  });
  const sqs = new SqsClientService(config);
  const client = sqs.client;
  const attributes = {
    FifoQueue: 'true',
    ContentBasedDeduplication: 'false',
    VisibilityTimeout: '60',
  };
  const { QueueUrl: dlq } = await client.send(
    new CreateQueueCommand({
      QueueName: config.getOrThrow('SQS_DLQ_NAME'),
      Attributes: attributes,
    }),
  );
  let source: string | undefined;
  try {
    const { Attributes } = await client.send(
      new GetQueueAttributesCommand({
        QueueUrl: dlq,
        AttributeNames: ['QueueArn'],
      }),
    );
    const created = await client.send(
      new CreateQueueCommand({
        QueueName: config.getOrThrow('SQS_REQUEST_QUEUE_NAME'),
        Attributes: {
          ...attributes,
          RedrivePolicy: JSON.stringify({
            deadLetterTargetArn: Attributes!.QueueArn,
            maxReceiveCount: '5',
          }),
        },
      }),
    );
    source = created.QueueUrl!;
  } catch (error) {
    await client.send(new DeleteQueueCommand({ QueueUrl: dlq }));
    sqs.onApplicationShutdown();
    throw error;
  }
  return {
    config,
    sqs,
    source,
    dlq: dlq!,
    queue: new SqsRequestQueue(sqs, config),
    async send(body: unknown, groupId: string) {
      await client.send(
        new SendMessageCommand({
          QueueUrl: source,
          MessageBody: typeof body === 'string' ? body : JSON.stringify(body),
          MessageGroupId: groupId,
          MessageDeduplicationId: randomUUID(),
        }),
      );
    },
    async readDlq() {
      return (
        (
          await client.send(
            new ReceiveMessageCommand({
              QueueUrl: dlq,
              WaitTimeSeconds: 0,
              MaxNumberOfMessages: 10,
              MessageAttributeNames: ['All'],
            }),
          )
        ).Messages ?? []
      );
    },
    async sourceMessages() {
      return (
        (
          await client.send(
            new ReceiveMessageCommand({
              QueueUrl: source,
              WaitTimeSeconds: 0,
              MaxNumberOfMessages: 10,
            }),
          )
        ).Messages ?? []
      );
    },
    async close() {
      try {
        await client.send(new DeleteQueueCommand({ QueueUrl: source }));
        await client.send(new DeleteQueueCommand({ QueueUrl: dlq }));
      } finally {
        sqs.onApplicationShutdown();
      }
    },
  };
}
