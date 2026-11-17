import type { TransactionFailureCode } from './transaction-failure-code.js';
import { DomainErrorCode } from './domain-error-code.js';
export class DomainError extends Error {
  constructor(
    public readonly code: DomainErrorCode | TransactionFailureCode,
    message: string = code,
  ) {
    super(message);
    this.name = new.target.name;
  }
}

export class InvalidTransactionStateError extends DomainError {
  constructor() {
    super(DomainErrorCode.InvalidTransactionState);
  }
}
