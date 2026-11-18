import { Injectable } from '@nestjs/common';

export enum CounterName {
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

/** Per-process, low-cardinality counters; scrape every replica and aggregate externally. */
@Injectable()
export class MetricsService {
  private readonly counters = new Map<CounterName, bigint>();
  increment(name: CounterName): void {
    this.counters.set(name, (this.counters.get(name) ?? 0n) + 1n);
  }
  render(): string {
    return Object.values(CounterName)
      .map(
        (name) =>
          `# HELP ${name} ${descriptions[name]}\n# TYPE ${name} counter\n${name} ${this.counters.get(name) ?? 0n}\n`,
      )
      .join('');
  }
}
