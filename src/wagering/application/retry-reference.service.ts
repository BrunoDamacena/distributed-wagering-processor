import type { ReferenceRetryStore } from './reference-retry-store.js';
import { applyWager } from './apply-wager.js';

export class RetryReferenceService {
  constructor(private readonly store: ReferenceRetryStore) {}
  execute() {
    return this.store.withDueReference(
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
          correlationId,
          attempts: schedule.attempts + 1,
        };
      },
    );
  }
}
