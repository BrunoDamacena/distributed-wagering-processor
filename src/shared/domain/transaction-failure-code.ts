/** Auditable transaction outcome codes, separate from invalid domain transitions. */
export enum TransactionFailureCode {
  PlayerMismatch = 'PLAYER_MISMATCH',
  CurrencyMismatch = 'CURRENCY_MISMATCH',
  InsufficientFunds = 'INSUFFICIENT_FUNDS',
  ReversalInsufficientFunds = 'REVERSAL_INSUFFICIENT_FUNDS',
  BalanceLimitExceeded = 'BALANCE_LIMIT_EXCEEDED',
  InvalidReferenceKind = 'INVALID_REFERENCE_KIND',
  ReferenceContextMismatch = 'REFERENCE_CONTEXT_MISMATCH',
  ReferenceNotProcessed = 'REFERENCE_NOT_PROCESSED',
  ReferenceAmountMismatch = 'REFERENCE_AMOUNT_MISMATCH',
  ReferenceAlreadyReversed = 'REFERENCE_ALREADY_REVERSED',
  ReferenceExpired = 'REFERENCE_EXPIRED',
  ReferenceNotFound = 'REFERENCE_NOT_FOUND',
  InfrastructureFailure = 'INFRASTRUCTURE_FAILURE',
}
