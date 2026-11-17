import { DomainErrorCode } from '../../shared/domain/domain-error-code.js';
import { DomainError } from '../../shared/domain/domain-error.js';
import { Money } from '../../shared/domain/money.js';
import {
  assertIdentifier,
  assertVersion,
  copyDate,
} from '../../shared/domain/validation.js';
import { WagerTransaction } from '../../wagering/domain/wager-transaction.js';
import { TransactionFailureCode } from '../../shared/domain/transaction-failure-code.js';
import {
  LedgerDirection,
  WagerTransactionKind,
} from '../../wagering/domain/wager-types.js';
import { WalletLedgerEntry } from './wallet-ledger-entry.js';

export interface WalletState {
  readonly id: string;
  readonly playerId: string;
  readonly currency: string;
  readonly balance: Money;
  readonly version: number;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export class Wallet {
  #state: WalletState;
  private constructor(state: WalletState) {
    this.#state = Object.freeze({
      ...state,
      createdAt: copyDate(state.createdAt),
      updatedAt: copyDate(state.updatedAt),
    });
    Object.freeze(this);
  }
  static open(input: {
    id: string;
    playerId: string;
    initialBalance: Money;
    at: Date;
  }): Wallet {
    assertIdentifier(input.id);
    assertIdentifier(input.playerId);
    if (input.initialBalance.isNegative())
      throw new DomainError(DomainErrorCode.NegativeInitialBalance);
    return new Wallet({
      id: input.id,
      playerId: input.playerId,
      currency: input.initialBalance.currency,
      balance: input.initialBalance,
      version: 1,
      createdAt: input.at,
      updatedAt: input.at,
    });
  }
  static rehydrate(state: WalletState): Wallet {
    return new Wallet(state);
  }
  get id() {
    return this.#state.id;
  }
  get playerId() {
    return this.#state.playerId;
  }
  get currency() {
    return this.#state.currency;
  }
  get balance() {
    return this.#state.balance;
  }
  get version() {
    return this.#state.version;
  }
  get createdAt() {
    return copyDate(this.#state.createdAt);
  }
  get updatedAt() {
    return copyDate(this.#state.updatedAt);
  }

  /** Caller must hold the database wallet lock and persist every returned change atomically. */
  apply(
    transaction: WagerTransaction,
    input: { ledgerEntryId: string; at: Date; reference?: WagerTransaction },
  ): WalletLedgerEntry | undefined {
    transaction.assertMutable();
    transaction.assertWallet(this);
    if (transaction.kind === WagerTransactionKind.Opening)
      throw new DomainError(DomainErrorCode.OpeningRequiresCreationFlow);
    const at = copyDate(input.at);
    if (at < this.#state.updatedAt)
      throw new DomainError(DomainErrorCode.InvalidTransitionTime);
    const direction = transaction.ledgerDirectionFor(input.reference);
    const referenceId = transaction.referenceExternalTransactionId
      ? input.reference?.id
      : undefined;
    if (!direction) {
      transaction.markProcessed(
        referenceId,
        { balance: this.balance, walletVersion: this.version },
        at,
      );
      return undefined;
    }
    if (
      direction === LedgerDirection.Debit &&
      this.balance.isLessThan(transaction.money)
    ) {
      throw new DomainError(
        transaction.kind === WagerTransactionKind.Rollback
          ? TransactionFailureCode.ReversalInsufficientFunds
          : TransactionFailureCode.InsufficientFunds,
      );
    }
    let after: Money;
    try {
      after =
        direction === LedgerDirection.Debit
          ? this.balance.subtract(transaction.money)
          : this.balance.add(transaction.money);
    } catch (error) {
      if (
        error instanceof DomainError &&
        error.code === DomainErrorCode.MoneyRangeExceeded
      )
        throw new DomainError(TransactionFailureCode.BalanceLimitExceeded);
      throw error;
    }
    const version = this.version + 1;
    assertVersion(version);
    const entry = WalletLedgerEntry.create({
      id: input.ledgerEntryId,
      walletId: this.id,
      transactionId: transaction.id,
      walletVersion: version,
      direction,
      money: transaction.money,
      balanceBefore: this.balance,
      balanceAfter: after,
      createdAt: at,
    });
    // Everything that can reject is checked before either aggregate is changed.
    transaction.markProcessed(
      referenceId,
      { balance: after, walletVersion: version },
      at,
    );
    this.#state = Object.freeze({
      ...this.#state,
      balance: after,
      version,
      updatedAt: at,
    });
    return entry;
  }
}
