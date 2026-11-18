import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  ReceiveMessageCommand,
  DeleteMessageCommand,
  ChangeMessageVisibilityCommand,
  SendMessageCommand,
} from '@aws-sdk/client-sqs';
import { createHash } from 'node:crypto';
import { SqsClientService } from '../../infrastructure/sqs-client.service.js';
import type {
  RequestQueue,
  QueueDelivery,
} from '../application/request-queue.js';
import {
  LONG_POLL_SECONDS,
  SQS_CALL_TIMEOUT_MS,
  VISIBILITY_SECONDS,
} from '../application/consumer-policy.js';

@Injectable()
export class SqsRequestQueue implements RequestQueue {
  constructor(
    private readonly sqs: SqsClientService,
    private readonly config: ConfigService,
  ) {}
  private async prepare(
    configKey: string,
    timeoutMs = SQS_CALL_TIMEOUT_MS,
    signal?: AbortSignal,
  ) {
    const deadline = AbortSignal.timeout(timeoutMs);
    const abortSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
    const QueueUrl = await this.sqs.queueUrl(
      this.config.getOrThrow<string>(configKey),
      abortSignal,
    );
    return { QueueUrl, abortSignal };
  }

  async receive(signal: AbortSignal): Promise<QueueDelivery | undefined> {
    const { QueueUrl, abortSignal } = await this.prepare(
      'SQS_REQUEST_QUEUE_NAME',
      LONG_POLL_SECONDS * 1000 + SQS_CALL_TIMEOUT_MS,
      signal,
    );
    const response = await this.sqs.client.send(
      new ReceiveMessageCommand({
        QueueUrl,
        MaxNumberOfMessages: 1,
        WaitTimeSeconds: LONG_POLL_SECONDS,
        VisibilityTimeout: VISIBILITY_SECONDS,
        MessageSystemAttributeNames: [
          'ApproximateReceiveCount',
          'MessageGroupId',
        ],
      }),
      { abortSignal },
    );
    const message = response.Messages?.[0];
    if (!message) return undefined;
    if (!message.ReceiptHandle || !message.MessageId)
      throw new Error('Incomplete queue delivery');
    const count = Number(message.Attributes?.ApproximateReceiveCount);
    return {
      receiptHandle: message.ReceiptHandle,
      brokerMessageId: message.MessageId,
      body: message.Body ?? '',
      groupId: message.Attributes?.MessageGroupId,
      receiveCount: Number.isSafeInteger(count) && count > 0 ? count : 1,
    };
  }
  async acknowledge(delivery: QueueDelivery): Promise<void> {
    const { QueueUrl, abortSignal } = await this.prepare(
      'SQS_REQUEST_QUEUE_NAME',
    );
    await this.sqs.client.send(
      new DeleteMessageCommand({
        QueueUrl,
        ReceiptHandle: delivery.receiptHandle,
      }),
      { abortSignal },
    );
  }
  async changeVisibility(
    delivery: QueueDelivery,
    seconds: number,
  ): Promise<void> {
    const { QueueUrl, abortSignal } = await this.prepare(
      'SQS_REQUEST_QUEUE_NAME',
    );
    await this.sqs.client.send(
      new ChangeMessageVisibilityCommand({
        QueueUrl,
        ReceiptHandle: delivery.receiptHandle,
        VisibilityTimeout: seconds,
      }),
      { abortSignal },
    );
  }
  async deadLetter(
    delivery: QueueDelivery,
    failureCode: string,
  ): Promise<void> {
    const { QueueUrl, abortSignal } = await this.prepare('SQS_DLQ_NAME');
    const source = this.config.getOrThrow<string>('SQS_REQUEST_QUEUE_NAME');
    const deduplicationId = createHash('sha256')
      .update(`${source}:${delivery.brokerMessageId}`)
      .digest('hex');
    // Send before deleting the source. A crash can duplicate a DLQ delivery, never lose it.
    await this.sqs.client.send(
      new SendMessageCommand({
        QueueUrl,
        MessageBody: delivery.body,
        MessageGroupId: delivery.groupId ?? delivery.brokerMessageId,
        MessageDeduplicationId: deduplicationId,
        MessageAttributes: {
          failureCode: { DataType: 'String', StringValue: failureCode },
        },
      }),
      { abortSignal },
    );
  }
}
