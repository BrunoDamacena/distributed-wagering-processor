import type { ReferenceSchedule } from './wager-store.js';

export const REFERENCE_TTL_MS = 15 * 60 * 1000;
export const REFERENCE_POLL_MS = 1000;
export const REFERENCE_CONCURRENCY = 2;
const INITIAL_RETRY_MS = 1000;
const MAX_RETRY_MS = 60_000;

export function initialReferenceSchedule(now: Date): ReferenceSchedule {
  return {
    attempts: 0,
    nextAttemptAt: new Date(now.getTime() + INITIAL_RETRY_MS),
    expiresAt: new Date(now.getTime() + REFERENCE_TTL_MS),
  };
}
export function advanceReferenceSchedule(
  previous: ReferenceSchedule,
  now: Date,
): ReferenceSchedule {
  const attempts = previous.attempts + 1;
  const delay = Math.min(
    MAX_RETRY_MS,
    INITIAL_RETRY_MS * 2 ** Math.min(attempts, 10),
  );
  return {
    attempts,
    expiresAt: new Date(previous.expiresAt),
    nextAttemptAt: new Date(
      Math.min(previous.expiresAt.getTime(), now.getTime() + delay),
    ),
  };
}
