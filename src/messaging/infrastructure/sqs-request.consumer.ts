import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type BeforeApplicationShutdown,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { setTimeout as delay } from 'node:timers/promises';
import {
  REQUEST_QUEUE,
  type RequestQueue,
  type QueueDelivery,
} from '../application/request-queue.js';
import {
  CONSUMER_CONCURRENCY,
  HEARTBEAT_MS,
  VISIBILITY_SECONDS,
  POLL_RETRY_MS,
} from '../application/consumer-policy.js';
import { WagerMessageHandler } from './wager-message.handler.js';

@Injectable()
export class SqsRequestConsumer
  implements OnApplicationBootstrap, BeforeApplicationShutdown
{
  private readonly logger = new Logger(SqsRequestConsumer.name);
  private readonly stop = new AbortController();
  private tasks: Promise<void>[] = [];
  constructor(
    @Inject(REQUEST_QUEUE) private readonly queue: RequestQueue,
    private readonly handler: WagerMessageHandler,
    private readonly config: ConfigService,
  ) {}
  onApplicationBootstrap(): void {
    if (this.config.get<boolean>('SQS_CONSUMER_ENABLED') !== true) return;
    this.tasks = Array.from({ length: CONSUMER_CONCURRENCY }, () =>
      this.poll(),
    );
  }
  async beforeApplicationShutdown(): Promise<void> {
    this.stop.abort();
    await Promise.all(this.tasks);
  }
  private async poll(): Promise<void> {
    while (!this.stop.signal.aborted) {
      try {
        const delivery = await this.queue.receive(this.stop.signal);
        if (!delivery) continue;
        if (this.stop.signal.aborted)
          await this.queue.changeVisibility(delivery, 0);
        else await this.withHeartbeat(delivery);
      } catch {
        if (this.stop.signal.aborted) break;
        // SDK errors can include URLs/credentials/payloads; emit a bounded diagnostic only.
        this.logger.warn({ event: 'sqs.request.poll_or_delivery_failed' });
        await delay(POLL_RETRY_MS, undefined, {
          signal: this.stop.signal,
        }).catch(() => undefined);
      }
    }
  }
  private async withHeartbeat(delivery: QueueDelivery): Promise<void> {
    let extending = Promise.resolve();
    const heartbeat = setInterval(() => {
      extending = extending
        .then(() => this.queue.changeVisibility(delivery, VISIBILITY_SECONDS))
        .catch(() =>
          this.logger.warn({
            event: 'sqs.request.visibility_extension_failed',
            brokerMessageId: delivery.brokerMessageId,
          }),
        );
    }, HEARTBEAT_MS);
    heartbeat.unref();
    try {
      await this.handler.handle(delivery);
    } finally {
      clearInterval(heartbeat);
      await extending;
    }
  }
}
