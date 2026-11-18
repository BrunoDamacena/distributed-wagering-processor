import {
  measureWager,
  WagerIngress,
  NO_WAGER_TELEMETRY,
  type WagerTelemetry,
} from './wager-telemetry.js';
import type { ReferenceRetryStore } from './reference-retry-store.js';
import { applyWager } from './apply-wager.js';

export class RetryReferenceService {
  constructor(
    private readonly store: ReferenceRetryStore,
    private readonly telemetry: WagerTelemetry = NO_WAGER_TELEMETRY,
  ) {}
  execute() {
    return measureWager(this.telemetry, WagerIngress.Reference, () =>
      this.store.withDueReference(
        async ({ session, transaction, schedule, correlationId }) => {
          const result = await applyWager(
            session,
            transaction,
            correlationId,
            schedule,
          );
          return {
            ...result,
            walletId: transaction.walletId,
            providerId: transaction.providerId,
            correlationId,
            attempts: schedule.attempts + 1,
          };
        },
      ),
    );
  }
}
