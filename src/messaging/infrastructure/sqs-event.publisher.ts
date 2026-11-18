import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { SendMessageCommand } from '@aws-sdk/client-sqs';
import { SqsClientService } from '../../infrastructure/sqs-client.service.js';
import type { EventPublisher } from '../application/outbox-ports.js';
import type { OutboxMessage } from '../domain/outbox-message.js';
import { EVENT_SEND_TIMEOUT_MS } from '../application/outbox-policy.js';

@Injectable()
export class SqsEventPublisher implements EventPublisher {
  constructor(
    private readonly sqs: SqsClientService,
    private readonly config: ConfigService,
  ) {}
  async publish(message: OutboxMessage): Promise<void> {
    const abortSignal = AbortSignal.timeout(EVENT_SEND_TIMEOUT_MS);
    const QueueUrl = await this.sqs.queueUrl(
      this.config.getOrThrow<string>('SQS_EVENT_QUEUE_NAME'),
      abortSignal,
    );
    await this.sqs.client.send(
      new SendMessageCommand({
        QueueUrl,
        MessageBody: JSON.stringify(message.payload),
        MessageGroupId: message.aggregateId,
        MessageDeduplicationId: message.id,
      }),
      { abortSignal },
    );
  }
}
