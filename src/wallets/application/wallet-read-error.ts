export enum WalletReadErrorCode {
  NotFound = 'WALLET_NOT_FOUND',
  Unavailable = 'INFRASTRUCTURE_UNAVAILABLE',
  PersistenceFailure = 'FINANCIAL_PERSISTENCE_FAILURE',
}
/** Application errors translated into protocol-specific responses by the HTTP adapter. */
export class WalletReadError extends Error {
  constructor(
    public readonly code: WalletReadErrorCode,
    public readonly diagnosticCode?: string,
  ) {
    super(code);
    this.name = 'WalletReadError';
  }
}
