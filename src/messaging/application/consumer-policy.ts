export const MAX_RECEIVE_COUNT = 5;
export const REQUEST_CONSUMER_NAME = 'wager-requests-v1';
export const CONSUMER_CONCURRENCY = 4;
export const VISIBILITY_SECONDS = 60;
export const HEARTBEAT_MS = 20_000;
export const LONG_POLL_SECONDS = 20;
export const SQS_CALL_TIMEOUT_MS = 5000;
export const POLL_RETRY_MS = 1000;
const RETRY_BASE_SECONDS = 2;
const MAX_RETRY_SECONDS = 30;
export function retryVisibility(receiveCount: number): number {
  return Math.min(
    MAX_RETRY_SECONDS,
    RETRY_BASE_SECONDS * 2 ** Math.min(Math.max(receiveCount - 1, 0), 8),
  );
}
