import { Injectable } from '@nestjs/common';

export enum CounterName {
  ReconciliationChecks = 'wallet_reconciliation_checks_total',
  ReconciliationDiscrepancies = 'wallet_reconciliation_discrepancies_total',
}
const descriptions: Record<CounterName, string> = {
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
