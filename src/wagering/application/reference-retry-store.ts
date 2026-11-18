import type { WagerTransaction } from '../domain/wager-transaction.js';
import type { WagerSession, ReferenceSchedule } from './wager-store.js';

export const REFERENCE_RETRY_STORE = Symbol('REFERENCE_RETRY_STORE');
export interface PendingReferenceWork {
  session: WagerSession;
  transaction: WagerTransaction;
  schedule: ReferenceSchedule;
  correlationId: string;
}
export interface ReferenceRetryStore {
  withDueReference<T>(
    work: (pending: PendingReferenceWork) => Promise<T>,
  ): Promise<T | undefined>;
}
