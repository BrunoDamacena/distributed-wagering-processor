import {
  ConnectionException,
  UniqueConstraintViolationException,
} from '@mikro-orm/core';

const transientCodes = new Set([
  '40001',
  '40P01',
  '55P03',
  '57014',
  '53300',
  '57P01',
  '57P02',
  '57P03',
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EPIPE',
]);

// pg/pg-pool emit these timeout failures without a structured error code.
const transientMessages = new Set([
  'Query read timeout',
  'timeout exceeded when trying to connect',
  'Connection terminated due to connection timeout',
]);

export interface DatabaseErrorClassification {
  kind: 'unique' | 'transient' | 'unexpected';
  code?: string;
  constraint?: string;
}

/** Persistence-only classification; callers decide HTTP responses, retries and logging. */
export function classifyDatabaseError(
  error: unknown,
): DatabaseErrorClassification {
  const fields =
    typeof error === 'object' && error !== null
      ? (error as { code?: unknown; constraint?: unknown })
      : {};
  const code = typeof fields.code === 'string' ? fields.code : undefined;
  const constraint =
    typeof fields.constraint === 'string' ? fields.constraint : undefined;
  if (error instanceof UniqueConstraintViolationException)
    return { kind: 'unique', code, constraint };
  const transient =
    error instanceof ConnectionException ||
    transientCodes.has(code ?? '') ||
    code?.startsWith('08') ||
    (error instanceof Error && transientMessages.has(error.message));
  return { kind: transient ? 'transient' : 'unexpected', code, constraint };
}
