import { metricHeader, metricSample } from './prometheus-format.js';
import { WagerMetrics } from './wager-metrics.js';
import type {
  WagerTelemetry,
  WagerObservation,
} from '../wagering/application/wager-telemetry.js';
import { Injectable } from '@nestjs/common';

export enum CounterName {
  WalletOpeningProcessed = 'wallet_opening_transactions_total',
  ReferenceAttempts = 'reference_retry_attempts_total',
  ReferenceProcessed = 'reference_retry_processed_total',
  ReferenceRejected = 'reference_retry_rejected_total',
  ReferenceExpired = 'reference_retry_expired_total',
  ReferenceFailures = 'reference_retry_failures_total',

  OutboxPublished = 'outbox_events_published_total',
  OutboxRetries = 'outbox_publication_retries_total',
  OutboxLeaseLost = 'outbox_lease_lost_total',
  OutboxFailures = 'outbox_worker_failures_total',

  QueueReceived = 'sqs_requests_received_total',
  QueueDuplicates = 'sqs_requests_duplicates_total',
  QueueRetries = 'sqs_requests_retries_total',
  QueueDeadLettered = 'sqs_requests_dead_lettered_total',
  QueueProcessed = 'sqs_requests_processed_total',
  QueueRejected = 'sqs_requests_rejected_total',
  QueueFailed = 'sqs_requests_failed_total',
  QueuePending = 'sqs_requests_pending_total',

  ReconciliationChecks = 'wallet_reconciliation_checks_total',
  ReconciliationDiscrepancies = 'wallet_reconciliation_discrepancies_total',
}
const descriptions: Record<CounterName, string> = {
  [CounterName.WalletOpeningProcessed]:
    'Observed committed internal OPENING transactions from wallet creation.',
  [CounterName.ReferenceAttempts]: 'Committed reference reprocessing attempts.',
  [CounterName.ReferenceProcessed]:
    'Pending references resolved to processed transactions.',
  [CounterName.ReferenceRejected]: 'Pending references finalized as rejected.',
  [CounterName.ReferenceExpired]: 'Pending references rejected at their TTL.',
  [CounterName.ReferenceFailures]:
    'Rolled-back reference retry or polling failures.',

  [CounterName.OutboxPublished]:
    'Events marked published after confirmed SQS send.',
  [CounterName.OutboxRetries]:
    'Persisted publication retries after send failure.',
  [CounterName.OutboxLeaseLost]:
    'Publication results rejected because the lease no longer belongs to this publisher.',
  [CounterName.OutboxFailures]:
    'Outbox claim, statistics or settlement failures.',

  [CounterName.QueueFailed]:
    'SQS deliveries returning a failed transaction, including replay.',
  [CounterName.QueueReceived]: 'SQS request deliveries received.',
  [CounterName.QueueDuplicates]:
    'SQS deliveries replaying a durable operation.',
  [CounterName.QueueRetries]: 'SQS deliveries scheduled for retry.',
  [CounterName.QueueDeadLettered]:
    'Confirmed sends of request deliveries to the DLQ.',
  [CounterName.QueueProcessed]:
    'SQS deliveries returning a processed transaction, including replay.',
  [CounterName.QueueRejected]:
    'SQS deliveries returning a rejected transaction, including replay.',
  [CounterName.QueuePending]:
    'SQS deliveries returning a pending transaction, including replay.',

  [CounterName.ReconciliationChecks]:
    'Completed wallet balance reconciliation checks.',
  [CounterName.ReconciliationDiscrepancies]:
    'Wallet balance reconciliation checks reporting a discrepancy.',
};

export enum GaugeName {
  OutboxPending = 'outbox_pending_events',
  OutboxLagSeconds = 'outbox_oldest_pending_age_seconds',
  OutboxStatsTimestampSeconds = 'outbox_stats_last_success_timestamp_seconds',
}
const gaugeDescriptions: Record<GaugeName, string> = {
  [GaugeName.OutboxPending]:
    'Shared database unpublished event count, not summed across replicas.',
  [GaugeName.OutboxLagSeconds]:
    'Age in seconds of the oldest unpublished event.',
  [GaugeName.OutboxStatsTimestampSeconds]:
    'Unix timestamp of the last successful outbox statistics query.',
};

/** Per-process, low-cardinality counters; scrape every replica and aggregate externally. */
@Injectable()
export class MetricsService implements WagerTelemetry {
  private readonly wagerMetrics = new WagerMetrics();
  observeWager(observation: WagerObservation): void {
    this.wagerMetrics.observe(observation);
  }
  private readonly counters = new Map<CounterName, bigint>();
  private readonly gauges = new Map<GaugeName, number>();
  setGauge(name: GaugeName, value: number): void {
    if (!Number.isFinite(value) || value < 0)
      throw new RangeError('Invalid metric value');
    this.gauges.set(name, value);
  }
  increment(name: CounterName): void {
    this.counters.set(name, (this.counters.get(name) ?? 0n) + 1n);
  }
  render(): string {
    const counters = Object.values(CounterName).flatMap((name) => [
      ...metricHeader(name, descriptions[name], 'counter'),
      metricSample(name, this.counters.get(name) ?? 0n),
    ]);
    const gauges = Object.values(GaugeName).flatMap((name) => [
      ...metricHeader(name, gaugeDescriptions[name], 'gauge'),
      metricSample(name, this.gauges.get(name) ?? 0),
    ]);
    return (
      [...counters, ...gauges].join('\n') + '\n' + this.wagerMetrics.render()
    );
  }
}
