import { metricHeader, metricSample } from './prometheus-format.js';
import {
  WagerIngress,
  WagerAttemptOutcome,
  type WagerObservation,
} from '../wagering/application/wager-telemetry.js';
import { WagerTransactionStatus } from '../wagering/domain/wager-types.js';

export enum WagerMetricName {
  Attempts = 'wager_processing_attempts_total',
  Transitions = 'wager_outcome_transitions_total',
  Accepted = 'wager_operations_accepted_total',
  Duplicates = 'wager_duplicates_total',
  Conflicts = 'wager_identity_conflicts_total',
  DatabaseConflicts = 'wager_database_conflicts_total',
  Duration = 'wager_processing_duration_seconds',
}
export enum DatabaseConflictCategory {
  Deadlock = 'deadlock',
  LockUnavailable = 'lock_unavailable',
  Serialization = 'serialization',
  QueryCancelled = 'query_cancelled',
}
// Query cancellation is not proof of a lock timeout; pool exhaustion has no SQLSTATE here.
const databaseCategories: Record<string, DatabaseConflictCategory> = {
  '40P01': DatabaseConflictCategory.Deadlock,
  '55P03': DatabaseConflictCategory.LockUnavailable,
  '40001': DatabaseConflictCategory.Serialization,
  '57014': DatabaseConflictCategory.QueryCancelled,
};
const BUCKETS = [
  0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10,
] as const;
const help: Record<WagerMetricName, string> = {
  [WagerMetricName.Attempts]:
    'Shared wagering use-case attempts, excluding successful idle reference polls.',
  [WagerMetricName.Transitions]:
    'Observed committed wagering status transitions; waiting retries and replays excluded.',
  [WagerMetricName.Accepted]:
    'Observed newly committed external operations; retries and replays excluded.',
  [WagerMetricName.Duplicates]:
    'Attempts returning an existing operation result.',
  [WagerMetricName.Conflicts]:
    'Attempts rejected for operation or inbox identity conflict.',
  [WagerMetricName.DatabaseConflicts]:
    'Wagering database failures by bounded SQLSTATE category.',
  [WagerMetricName.Duration]:
    'Shared wagering use-case duration in seconds, including database wait and failures.',
};
const sample = (
  name: string,
  ingress: WagerIngress,
  extra?: [string, string],
) =>
  `${name}{ingress="${ingress}"${extra ? `,${extra[0]}="${extra[1]}"` : ''}}`;

function counterLabels(
  name: WagerMetricName,
): Array<[string, string] | undefined> {
  if (name === WagerMetricName.Attempts)
    return Object.values(WagerAttemptOutcome).map((value) => [
      'outcome',
      value,
    ]);
  if (name === WagerMetricName.Transitions)
    return Object.values(WagerTransactionStatus).map((value) => [
      'status',
      value,
    ]);
  if (name === WagerMetricName.DatabaseConflicts)
    return Object.values(DatabaseConflictCategory).map((value) => [
      'category',
      value,
    ]);
  return [undefined];
}

/** Fixed enum labels only. No request identifiers or unbounded error codes enter metric keys. */
export class WagerMetrics {
  private readonly counters = new Map<string, bigint>();
  private readonly histograms = new Map<
    WagerIngress,
    { count: bigint; sum: number; buckets: bigint[] }
  >();
  private increment(key: string) {
    this.counters.set(key, (this.counters.get(key) ?? 0n) + 1n);
  }
  observe(observation: WagerObservation): void {
    const { ingress, outcome, durationSeconds, committedStatus } = observation;
    if (
      !Object.values(WagerIngress).includes(ingress) ||
      !Object.values(WagerAttemptOutcome).includes(outcome) ||
      (committedStatus !== undefined &&
        !Object.values(WagerTransactionStatus).includes(committedStatus)) ||
      !Number.isFinite(durationSeconds) ||
      durationSeconds < 0
    )
      throw new RangeError('Invalid wagering observation');
    this.increment(
      sample(WagerMetricName.Attempts, ingress, ['outcome', outcome]),
    );
    if (committedStatus)
      this.increment(
        sample(WagerMetricName.Transitions, ingress, [
          'status',
          committedStatus,
        ]),
      );
    if (observation.accepted)
      this.increment(sample(WagerMetricName.Accepted, ingress));
    if (outcome === WagerAttemptOutcome.Replay)
      this.increment(sample(WagerMetricName.Duplicates, ingress));
    if (outcome === WagerAttemptOutcome.Conflict)
      this.increment(sample(WagerMetricName.Conflicts, ingress));
    const category =
      observation.databaseCode &&
      Object.hasOwn(databaseCategories, observation.databaseCode)
        ? databaseCategories[observation.databaseCode]
        : undefined;
    if (category)
      this.increment(
        sample(WagerMetricName.DatabaseConflicts, ingress, [
          'category',
          category,
        ]),
      );
    const histogram = this.histograms.get(ingress) ?? {
      count: 0n,
      sum: 0,
      buckets: BUCKETS.map(() => 0n),
    };
    histogram.count++;
    histogram.sum += durationSeconds;
    BUCKETS.forEach((bound, index) => {
      if (durationSeconds <= bound)
        histogram.buckets[index] = histogram.buckets[index]! + 1n;
    });
    this.histograms.set(ingress, histogram);
  }
  render(): string {
    const lines = Object.values(WagerMetricName).flatMap((name) =>
      name === WagerMetricName.Duration
        ? this.renderHistogram()
        : this.renderCounter(name),
    );
    return lines.join('\n') + '\n';
  }

  private renderCounter(name: WagerMetricName): string[] {
    const lines = metricHeader(name, help[name], 'counter');
    const labels = counterLabels(name);
    for (const ingress of Object.values(WagerIngress)) {
      for (const label of labels) {
        const key = sample(name, ingress, label);
        lines.push(metricSample(key, this.counters.get(key) ?? 0n));
      }
    }
    return lines;
  }

  private renderHistogram(): string[] {
    const name = WagerMetricName.Duration;
    const lines = metricHeader(name, help[name], 'histogram');
    for (const ingress of Object.values(WagerIngress)) {
      const histogram = this.histograms.get(ingress);
      BUCKETS.forEach((bound, index) =>
        lines.push(
          metricSample(
            sample(`${name}_bucket`, ingress, ['le', String(bound)]),
            histogram?.buckets[index] ?? 0n,
          ),
        ),
      );
      lines.push(
        metricSample(
          sample(`${name}_bucket`, ingress, ['le', '+Inf']),
          histogram?.count ?? 0n,
        ),
        metricSample(sample(`${name}_sum`, ingress), histogram?.sum ?? 0),
        metricSample(sample(`${name}_count`, ingress), histogram?.count ?? 0n),
      );
    }
    return lines;
  }
}
