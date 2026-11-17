import { DomainErrorCode } from '../../shared/domain/domain-error-code.js';
import { DomainError } from '../../shared/domain/domain-error.js';
import { Money } from '../../shared/domain/money.js';
import {
  assertIdentifier,
  assertVersion,
  copyDate,
} from '../../shared/domain/validation.js';
import { LedgerDirection } from '../../wagering/domain/wager-types.js';

export interface LedgerEntryState {
  readonly id: string;
  readonly walletId: string;
  readonly transactionId: string;
  readonly walletVersion: number;
  readonly direction: LedgerDirection;
  readonly money: Money;
  readonly balanceBefore: Money;
  readonly balanceAfter: Money;
  readonly createdAt: Date;
}

export class WalletLedgerEntry {
  readonly #state: LedgerEntryState;
  private constructor(state: LedgerEntryState) {
    this.#state = Object.freeze({
      ...state,
      createdAt: copyDate(state.createdAt),
    });
    Object.freeze(this);
  }
  static create(state: LedgerEntryState): WalletLedgerEntry {
    for (const id of [state.id, state.walletId, state.transactionId])
      assertIdentifier(id);
    assertVersion(state.walletVersion);
    if (
      !state.money.isPositive() ||
      state.balanceBefore.isNegative() ||
      state.balanceAfter.isNegative()
    ) {
      throw new DomainError(DomainErrorCode.InvalidLedgerEntry);
    }
    const entry = new WalletLedgerEntry(state);
    if (!entry.isBalanced())
      throw new DomainError(DomainErrorCode.UnbalancedLedgerEntry);
    return entry;
  }
  static rehydrate(state: LedgerEntryState): WalletLedgerEntry {
    return new WalletLedgerEntry(state);
  }
  get id() {
    return this.#state.id;
  }
  get walletId() {
    return this.#state.walletId;
  }
  get transactionId() {
    return this.#state.transactionId;
  }
  get walletVersion() {
    return this.#state.walletVersion;
  }
  get direction() {
    return this.#state.direction;
  }
  get money() {
    return this.#state.money;
  }
  get balanceBefore() {
    return this.#state.balanceBefore;
  }
  get balanceAfter() {
    return this.#state.balanceAfter;
  }
  get createdAt() {
    return copyDate(this.#state.createdAt);
  }
  isBalanced(): boolean {
    if (!Object.values(LedgerDirection).includes(this.direction))
      throw new DomainError(DomainErrorCode.InvalidLedgerDirection);
    const expected =
      this.direction === LedgerDirection.Credit
        ? this.balanceBefore.add(this.money)
        : this.balanceBefore.subtract(this.money);
    return expected.equals(this.balanceAfter);
  }
}
