import { Inject, Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { ProcessWagerService } from '../../wagering/application/process-wager.service.js';
import {
  WagerApplicationError,
  WagerApplicationErrorCode,
} from '../../wagering/application/wager-application-error.js';
import {
  MetricsService,
  CounterName,
} from '../../observability/metrics.service.js';
import {
  REQUEST_QUEUE,
  type RequestQueue,
  type QueueDelivery,
} from '../application/request-queue.js';
import { requestEnvelopeSchema } from '../application/request-envelope.js';
import {
  REQUEST_CONSUMER_NAME,
  MAX_RECEIVE_COUNT,
  retryVisibility,
} from '../application/consumer-policy.js';
import { MessageFailureCode } from '../application/message-failure-code.js';
import { WagerTransactionStatus } from '../../wagering/domain/wager-types.js';

const counterByTransactionStatus = {
  [WagerTransactionStatus.Pending]: CounterName.QueuePending,
  [WagerTransactionStatus.PendingReference]: CounterName.QueuePending,
  [WagerTransactionStatus.Processed]: CounterName.QueueProcessed,
  [WagerTransactionStatus.Rejected]: CounterName.QueueRejected,
  [WagerTransactionStatus.Failed]: CounterName.QueueFailed,
} satisfies Record<WagerTransactionStatus, CounterName>;

@Injectable()
export class WagerMessageHandler {
  private readonly logger = new Logger(WagerMessageHandler.name);
  constructor(
    private readonly processor: ProcessWagerService,
    @Inject(REQUEST_QUEUE) private readonly queue: RequestQueue,
    private readonly metrics: MetricsService,
  ) {}

  async handle(delivery: QueueDelivery): Promise<void> {
    this.metrics.increment(CounterName.QueueReceived);
    let body: unknown;
    try {
      body = JSON.parse(delivery.body);
    } catch {
      /* Unparseable bodies follow the permanent failure path. */
    }
    const parsed = requestEnvelopeSchema.safeParse(body);
    const base = {
      brokerMessageId: delivery.brokerMessageId,
      receiveCount: delivery.receiveCount,
    };
    if (!parsed.success) {
      await this.deadLetter(delivery, MessageFailureCode.InvalidEnvelope, base);
      return;
    }
    const envelope = parsed.data;
    const context = {
      ...base,
      correlationId: envelope.correlationId ?? randomUUID(),
      messageId: envelope.messageId,
      providerId: envelope.data.providerId,
      walletId: envelope.data.walletId,
    };
    if (delivery.groupId?.toLowerCase() !== envelope.data.walletId) {
      await this.deadLetter(delivery, MessageFailureCode.InvalidGroup, context);
      return;
    }
    let result;
    try {
      result = await this.processor.execute(envelope.data, {
        correlationId: context.correlationId,
        delivery: {
          consumerName: REQUEST_CONSUMER_NAME,
          messageId: envelope.messageId,
        },
      });
    } catch (error) {
      if (
        error instanceof WagerApplicationError &&
        error.code === WagerApplicationErrorCode.InfrastructureUnavailable
      ) {
        if (delivery.receiveCount >= MAX_RECEIVE_COUNT)
          await this.deadLetter(
            delivery,
            MessageFailureCode.RetryExhausted,
            context,
          );
        else {
          const retrySeconds = retryVisibility(delivery.receiveCount);
          await this.queue.changeVisibility(delivery, retrySeconds);
          this.metrics.increment(CounterName.QueueRetries);
          this.logger.warn({
            event: 'sqs.request.retry',
            ...context,
            code: error.code,
            retrySeconds,
          });
        }
      } else {
        await this.deadLetter(
          delivery,
          error instanceof WagerApplicationError
            ? error.code
            : MessageFailureCode.ProcessingFailure,
          context,
        );
      }
      return;
    }
    if (result.idempotentReplay)
      this.metrics.increment(CounterName.QueueDuplicates);
    this.metrics.increment(counterByTransactionStatus[result.status]);
    // execute resolves only after the PostgreSQL commit. Ack failures leave the message retryable.
    // Keep this outside the processing catch: SQS outages must never become permanent business failures.
    await this.queue.acknowledge(delivery);
    this.logger.log({
      event: 'sqs.request.acknowledged',
      ...context,
      transactionId: result.transactionId,
      status: result.status,
      failureCode: result.failureCode,
      idempotentReplay: result.idempotentReplay,
    });
  }
  private async deadLetter(
    delivery: QueueDelivery,
    code: string,
    context: object,
  ): Promise<void> {
    await this.queue.deadLetter(delivery, code);
    this.metrics.increment(CounterName.QueueDeadLettered);
    await this.queue.acknowledge(delivery);
    this.logger.error({ event: 'sqs.request.dead_lettered', ...context, code });
  }
}
