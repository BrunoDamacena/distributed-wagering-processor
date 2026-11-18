import { WagerTransactionStatus } from '../domain/wager-types.js';
import {
  WagerApplicationError,
  WagerApplicationErrorCode,
} from './wager-application-error.js';

export const WAGER_TELEMETRY = Symbol('WAGER_TELEMETRY');
export enum WagerIngress {
  Http = 'http',
  Sqs = 'sqs',
  Reference = 'reference',
}
export enum WagerAttemptOutcome {
  Processed = 'processed',
  Rejected = 'rejected',
  Pending = 'pending',
  Replay = 'replay',
  Conflict = 'conflict',
  Invalid = 'invalid',
  Unavailable = 'unavailable',
  Error = 'error',
}
export interface WagerObservation {
  ingress: WagerIngress;
  outcome: WagerAttemptOutcome;
  durationSeconds: number;
  committedStatus?: WagerTransactionStatus;
  accepted: boolean;
  databaseCode?: string;
}
export interface WagerTelemetry {
  observeWager(observation: WagerObservation): void;
}
const noTelemetry: WagerTelemetry = { observeWager: () => undefined };
export const NO_WAGER_TELEMETRY: WagerTelemetry = Object.freeze(noTelemetry);
interface AttemptResult {
  status: WagerTransactionStatus;
  idempotentReplay: boolean;
}

function resultOutcome(result: AttemptResult): WagerAttemptOutcome {
  if (result.idempotentReplay) return WagerAttemptOutcome.Replay;
  switch (result.status) {
    case WagerTransactionStatus.Processed:
      return WagerAttemptOutcome.Processed;
    case WagerTransactionStatus.Rejected:
      return WagerAttemptOutcome.Rejected;
    case WagerTransactionStatus.Failed:
      return WagerAttemptOutcome.Error;
    default:
      return WagerAttemptOutcome.Pending;
  }
}
function errorOutcome(error: unknown): WagerAttemptOutcome {
  const code = error instanceof WagerApplicationError ? error.code : undefined;
  switch (code) {
    case WagerApplicationErrorCode.IdempotencyConflict:
    case WagerApplicationErrorCode.InboxPayloadConflict:
      return WagerAttemptOutcome.Conflict;
    case WagerApplicationErrorCode.InvalidRequest:
      return WagerAttemptOutcome.Invalid;
    case WagerApplicationErrorCode.InfrastructureUnavailable:
      return WagerAttemptOutcome.Unavailable;
    default:
      return WagerAttemptOutcome.Error;
  }
}

/** Metrics run after work settles; an exporter failure must never change a financial result. */
export async function measureWager<T extends AttemptResult | undefined>(
  telemetry: WagerTelemetry,
  ingress: WagerIngress,
  work: () => Promise<T>,
): Promise<T> {
  const started = performance.now();
  let observation: Omit<WagerObservation, 'durationSeconds'> | undefined;
  try {
    const result = await work();
    if (result) {
      const replay = result.idempotentReplay;
      const outcome = resultOutcome(result);
      const committed =
        !replay &&
        (ingress !== WagerIngress.Reference ||
          result.status !== WagerTransactionStatus.PendingReference);
      observation = {
        ingress,
        outcome,
        accepted: !replay && ingress !== WagerIngress.Reference,
        committedStatus: committed ? result.status : undefined,
      };
    }
    return result;
  } catch (error) {
    const outcome = errorOutcome(error);
    observation = {
      ingress,
      outcome,
      accepted: false,
      databaseCode:
        error instanceof WagerApplicationError
          ? error.diagnosticCode
          : undefined,
    };
    throw error;
  } finally {
    if (observation) {
      try {
        telemetry.observeWager({
          ...observation,
          durationSeconds: (performance.now() - started) / 1000,
        });
      } catch {
        /* Financial commit/response semantics do not depend on telemetry availability. */
      }
    }
  }
}
