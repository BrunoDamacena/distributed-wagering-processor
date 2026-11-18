export enum WalletApplicationErrorCode {
  NotFound = 'WALLET_NOT_FOUND',
  AlreadyExists = 'WALLET_ALREADY_EXISTS',
  InvalidInitialBalance = 'INVALID_INITIAL_BALANCE',
  InvalidLedgerCursor = 'INVALID_LEDGER_CURSOR',
  Unavailable = 'INFRASTRUCTURE_UNAVAILABLE',
  PersistenceFailure = 'FINANCIAL_PERSISTENCE_FAILURE',
}

export type WalletOperation = 'creation' | 'query' | 'reconciliation';

/** Application failures translated by the wallet HTTP adapter. */
export class WalletApplicationError extends Error {
  constructor(
    public readonly code: WalletApplicationErrorCode,
    public readonly operation: WalletOperation,
    public readonly diagnosticCode?: string,
  ) {
    super(code);
    this.name = 'WalletApplicationError';
  }
}
