import { expect, test } from 'bun:test';
import { MetricsService } from '../src/observability/metrics.service.js';
import {
  measureWager,
  WagerIngress,
  WagerAttemptOutcome,
} from '../src/wagering/application/wager-telemetry.js';
import { WagerTransactionStatus as Status } from '../src/wagering/domain/wager-types.js';
import {
  WagerApplicationError,
  WagerApplicationErrorCode,
} from '../src/wagering/application/wager-application-error.js';

const value = (metrics: MetricsService, key: string) =>
  Number(
    metrics
      .render()
      .split('\n')
      .find((line) => line.startsWith(key + ' '))!
      .slice(key.length + 1),
  );
test('histograms use cumulative second buckets, overflow count and finite sums', () => {
  const metrics = new MetricsService();
  for (const durationSeconds of [0.001, 0.05, 20])
    metrics.observeWager({
      ingress: WagerIngress.Http,
      outcome: WagerAttemptOutcome.Processed,
      accepted: true,
      committedStatus: Status.Processed,
      durationSeconds,
    });
  expect(
    value(
      metrics,
      'wager_processing_duration_seconds_bucket{ingress="http",le="0.005"}',
    ),
  ).toBe(1);
  expect(
    value(
      metrics,
      'wager_processing_duration_seconds_bucket{ingress="http",le="0.05"}',
    ),
  ).toBe(2);
  expect(
    value(
      metrics,
      'wager_processing_duration_seconds_bucket{ingress="http",le="10"}',
    ),
  ).toBe(2);
  expect(
    value(
      metrics,
      'wager_processing_duration_seconds_bucket{ingress="http",le="+Inf"}',
    ),
  ).toBe(3);
  expect(
    value(metrics, 'wager_processing_duration_seconds_count{ingress="http"}'),
  ).toBe(3);
  expect(
    value(metrics, 'wager_processing_duration_seconds_sum{ingress="http"}'),
  ).toBeCloseTo(20.051, 8);
  expect(metrics.render()).toContain(
    '# TYPE wager_processing_duration_seconds histogram\n',
  );
});
test('measurement classifies SQLSTATE failures without exporting arbitrary codes or dynamic labels', async () => {
  const metrics = new MetricsService();
  for (const diagnosticCode of [
    '40P01',
    '55P03',
    '40001',
    '57014',
    'private-arbitrary-code',
    '__proto__',
  ]) {
    await measureWager(metrics, WagerIngress.Http, async () => {
      throw new WagerApplicationError(
        WagerApplicationErrorCode.InfrastructureUnavailable,
        diagnosticCode,
      );
    }).catch(() => undefined);
  }
  for (const category of [
    'deadlock',
    'lock_unavailable',
    'serialization',
    'query_cancelled',
  ])
    expect(
      value(
        metrics,
        `wager_database_conflicts_total{ingress="http",category="${category}"}`,
      ),
    ).toBe(1);
  expect(
    value(metrics, 'wager_processing_duration_seconds_count{ingress="http"}'),
  ).toBe(6);
  expect(
    value(metrics, 'wager_operations_accepted_total{ingress="http"}'),
  ).toBe(0);
  expect(metrics.render()).not.toContain('private-arbitrary-code');
  expect(metrics.render()).not.toContain('__proto__');
});
test('idle reference polls are excluded, waiting retries are attempts and final resolutions are transitions', async () => {
  const metrics = new MetricsService();
  await measureWager(metrics, WagerIngress.Reference, async () => undefined);
  expect(
    value(
      metrics,
      'wager_processing_duration_seconds_count{ingress="reference"}',
    ),
  ).toBe(0);
  await measureWager(metrics, WagerIngress.Reference, async () => ({
    status: Status.PendingReference,
    idempotentReplay: false,
  }));
  await measureWager(metrics, WagerIngress.Reference, async () => ({
    status: Status.Rejected,
    idempotentReplay: false,
  }));
  expect(
    value(
      metrics,
      'wager_processing_duration_seconds_count{ingress="reference"}',
    ),
  ).toBe(2);
  expect(
    value(
      metrics,
      'wager_outcome_transitions_total{ingress="reference",status="PENDING_REFERENCE"}',
    ),
  ).toBe(0);
  expect(
    value(
      metrics,
      'wager_outcome_transitions_total{ingress="reference",status="REJECTED"}',
    ),
  ).toBe(1);
});
test('telemetry failures cannot change an already completed result or replace a processing error', async () => {
  const failing = {
    observeWager: () => {
      throw new Error('telemetry-failed');
    },
  };
  const result = { status: Status.Processed, idempotentReplay: false };
  expect(
    await measureWager(failing, WagerIngress.Http, async () => result),
  ).toBe(result);
  const error = new Error('original-processing-error');
  expect(
    await measureWager(failing, WagerIngress.Http, async () => {
      throw error;
    }).catch((failure: unknown) => failure),
  ).toBe(error);
});
