const RETRY_BASE_MS = 1000;
const RETRY_MAX_MS = 60_000;
export function outboxRetryDelay(attempt: number): number {
  return Math.min(
    RETRY_MAX_MS,
    RETRY_BASE_MS * 2 ** Math.min(Math.max(attempt - 1, 0), 10),
  );
}
