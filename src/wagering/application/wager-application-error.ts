export enum WagerApplicationErrorCode {
  InboxPayloadConflict = 'INBOX_PAYLOAD_CONFLICT',
  InvalidRequest = 'INVALID_WAGER_REQUEST',
  WalletNotFound = 'WALLET_NOT_FOUND',
  TransactionNotFound = 'TRANSACTION_NOT_FOUND',
  IdempotencyConflict = 'IDEMPOTENCY_CONFLICT',
  InfrastructureUnavailable = 'INFRASTRUCTURE_UNAVAILABLE',
  PersistenceFailure = 'FINANCIAL_PERSISTENCE_FAILURE',
}
/** Transport-independent failures; HTTP and queue adapters choose their own responses. */
export class WagerApplicationError extends Error {
  constructor(
    public readonly code: WagerApplicationErrorCode,
    public readonly diagnosticCode?: string,
  ) {
    super(code);
    this.name = 'WagerApplicationError';
  }
}
