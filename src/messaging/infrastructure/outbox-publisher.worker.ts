import {
  Injectable,
  Inject,
  Logger,
  type OnApplicationBootstrap,
  type BeforeApplicationShutdown,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { setTimeout as delay } from 'node:timers/promises';
import {
  MetricsService,
  CounterName,
  GaugeName,
} from '../../observability/metrics.service.js';
import { OUTBOX_STORE, type OutboxStore } from '../application/outbox-ports.js';
import {
  OUTBOX_CONCURRENCY,
  OUTBOX_POLL_MS,
} from '../application/outbox-policy.js';
import { PublishOutboxService } from '../application/publish-outbox.service.js';

type PublishOutcome = NonNullable<
  Awaited<ReturnType<PublishOutboxService['execute']>>
>['outcome'];

const counterByPublishOutcome = {
  published: CounterName.OutboxPublished,
  retry: CounterName.OutboxRetries,
  'lease-lost': CounterName.OutboxLeaseLost,
} satisfies Record<PublishOutcome, CounterName>;

@Injectable()
export class OutboxPublisherWorker
  implements OnApplicationBootstrap, BeforeApplicationShutdown
{
  private readonly logger = new Logger(OutboxPublisherWorker.name);
  private readonly stop = new AbortController();
  private lastStatsAt = 0;
  private tasks: Promise<void>[] = [];
  constructor(
    private readonly relay: PublishOutboxService,
    @Inject(OUTBOX_STORE) private readonly store: OutboxStore,
    private readonly config: ConfigService,
    private readonly metrics: MetricsService,
  ) {}
  onApplicationBootstrap(): void {
    if (this.config.get<boolean>('OUTBOX_PUBLISHER_ENABLED') !== true) return;
    this.tasks = Array.from({ length: OUTBOX_CONCURRENCY }, () => this.run());
  }
  async beforeApplicationShutdown(): Promise<void> {
    this.stop.abort();
    await Promise.all(this.tasks);
  }
  private async run(): Promise<void> {
    while (!this.stop.signal.aborted) {
      try {
        const result = await this.relay.execute();
        if (result) {
          this.metrics.increment(counterByPublishOutcome[result.outcome]);
          this.logger.log({
            event: `outbox.${result.outcome}`,
            eventId: result.message.id,
            walletId: result.message.aggregateId,
            transactionId: result.message.transactionId,
            correlationId: result.message.payload.correlationId,
            attempts: result.message.attempts,
          });
          await this.updateStats();
          continue;
        }
        await this.updateStats();
      } catch {
        this.metrics.increment(CounterName.OutboxFailures);
        this.logger.warn({ event: 'outbox.poll_or_settlement_failed' });
      }
      await delay(OUTBOX_POLL_MS, undefined, {
        signal: this.stop.signal,
      }).catch(() => undefined);
    }
  }
  private async updateStats(): Promise<void> {
    if (Date.now() - this.lastStatsAt < OUTBOX_POLL_MS) return;
    this.lastStatsAt = Date.now();
    const stats = await this.store.stats();
    this.metrics.setGauge(GaugeName.OutboxPending, stats.pending);
    this.metrics.setGauge(GaugeName.OutboxLagSeconds, stats.lagSeconds);
    this.metrics.setGauge(
      GaugeName.OutboxStatsTimestampSeconds,
      Date.now() / 1000,
    );
  }
}
