import { DomainError } from './domain-error.js';

export function assertIdentifier(value: string, max = 128): void {
  if (
    typeof value !== 'string' ||
    value.trim().length === 0 ||
    value.length > max
  ) {
    throw new DomainError('INVALID_IDENTIFIER');
  }
}
export function copyDate(value: Date): Date {
  if (!(value instanceof Date) || !Number.isFinite(value.getTime()))
    throw new DomainError('INVALID_DATE');
  return new Date(value);
}
export function assertVersion(version: number): void {
  if (!Number.isInteger(version) || version < 1 || version > 2147483647)
    throw new DomainError('INVALID_WALLET_VERSION');
}
