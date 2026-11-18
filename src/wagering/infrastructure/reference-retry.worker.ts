import {
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type BeforeApplicationShutdown,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { setTimeout as delay } from 'node:timers/promises';
import {
  MetricsService,
  CounterName,
} from '../../observability/metrics.service.js';
import { RetryReferenceService } from '../application/retry-reference.service.js';
import {
  REFERENCE_CONCURRENCY,
  REFERENCE_POLL_MS,
} from '../application/reference-retry-policy.js';
import { WagerTransactionStatus } from '../domain/wager-types.js';
import { TransactionFailureCode } from '../../shared/domain/transaction-failure-code.js';

@Injectable()
export class ReferenceRetryWorker
  implements OnApplicationBootstrap, BeforeApplicationShutdown
{
  private readonly logger = new Logger(ReferenceRetryWorker.name);
  private readonly stop = new AbortController();
  private tasks: Promise<void>[] = [];
  constructor(
    private readonly retry: RetryReferenceService,
    private readonly config: ConfigService,
    private readonly metrics: MetricsService,
  ) {}
  onApplicationBootstrap(): void {
    if (this.config.get<boolean>('REFERENCE_RETRY_ENABLED') !== true) return;
    this.tasks = Array.from({ length: REFERENCE_CONCURRENCY }, () =>
      this.run(),
    );
  }
  async beforeApplicationShutdown(): Promise<void> {
    this.stop.abort();
    await Promise.all(this.tasks);
  }
  private async run(): Promise<void> {
    while (!this.stop.signal.aborted) {
      try {
        const result = await this.retry.execute();
        if (result) {
          this.metrics.increment(CounterName.ReferenceAttempts);
          if (result.status === WagerTransactionStatus.Processed)
            this.metrics.increment(CounterName.ReferenceProcessed);
          if (result.status === WagerTransactionStatus.Rejected)
            this.metrics.increment(CounterName.ReferenceRejected);
          if (result.failureCode === TransactionFailureCode.ReferenceExpired)
            this.metrics.increment(CounterName.ReferenceExpired);
          this.logger.log({
            event: 'reference.retry.completed',
            correlationId: result.correlationId,
            transactionId: result.transactionId,
            walletId: result.walletId,
            providerId: result.providerId,
            status: result.status,
            failureCode: result.failureCode,
            attempts: result.attempts,
          });
          continue;
        }
      } catch {
        this.metrics.increment(CounterName.ReferenceFailures);
        this.logger.warn({ event: 'reference.retry.failed' });
      }
      await delay(REFERENCE_POLL_MS, undefined, {
        signal: this.stop.signal,
      }).catch(() => undefined);
    }
  }
}
