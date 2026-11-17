import { DomainErrorCode } from '../../shared/domain/domain-error-code.js';
import {
  DomainError,
  InvalidTransactionStateError,
} from '../../shared/domain/domain-error.js';
import { Money } from '../../shared/domain/money.js';
import {
  assertIdentifier,
  assertVersion,
  copyDate,
} from '../../shared/domain/validation.js';
import { TransactionFailureCode } from '../../shared/domain/transaction-failure-code.js';
import {
  LedgerDirection,
  WagerTransactionKind as Kind,
  WagerTransactionStatus as Status,
} from './wager-types.js';

export interface WagerInput {
  readonly id: string;
  readonly providerId: string;
  readonly externalTransactionId: string;
  readonly idempotencyKey: string;
  readonly payloadHash: string;
  readonly walletId: string;
  readonly playerId: string;
  readonly roundId?: string;
  readonly gameId?: string;
  readonly kind: Kind;
  readonly money: Money;
  readonly referenceExternalTransactionId?: string;
  readonly createdAt: Date;
}
export interface TransactionResult {
  readonly balance: Money;
  readonly walletVersion: number;
}
export interface WagerTransactionState extends WagerInput {
  readonly status: Status;
  readonly referenceTransactionId?: string;
  readonly failureCode?: TransactionFailureCode;
  readonly result?: TransactionResult;
  readonly processedAt?: Date;
  readonly terminalAt?: Date;
}

export class WagerTransaction {
  #state: WagerTransactionState;
  private constructor(state: WagerTransactionState) {
    this.#state = Object.freeze({
      ...state,
      createdAt: copyDate(state.createdAt),
      processedAt: state.processedAt && copyDate(state.processedAt),
      terminalAt: state.terminalAt && copyDate(state.terminalAt),
      result: state.result && Object.freeze({ ...state.result }),
    });
    Object.freeze(this);
  }

  static create(input: WagerInput): WagerTransaction {
    if (
      input.kind === Kind.Opening ||
      input.providerId === '__internal__' ||
      (typeof input.idempotencyKey === 'string' &&
        input.idempotencyKey.startsWith('__internal__:'))
    ) {
      throw new DomainError(DomainErrorCode.ReservedInternalOperation);
    }
    return WagerTransaction.newPending(input);
  }
  static opening(input: {
    id: string;
    walletId: string;
    playerId: string;
    money: Money;
    payloadHash: string;
    createdAt: Date;
  }): WagerTransaction {
    return WagerTransaction.newPending({
      ...input,
      kind: Kind.Opening,
      providerId: '__internal__',
      externalTransactionId: `opening:${input.walletId}`,
      idempotencyKey: `__internal__:opening:${input.walletId}`,
    });
  }
  private static newPending(input: WagerInput): WagerTransaction {
    for (const id of [
      input.id,
      input.providerId,
      input.externalTransactionId,
      input.walletId,
      input.playerId,
    ])
      assertIdentifier(id);
    assertIdentifier(input.idempotencyKey, 256);
    if (
      typeof input.payloadHash !== 'string' ||
      input.payloadHash.length !== 64 ||
      !/^[0-9a-f]{64}$/.test(input.payloadHash)
    )
      throw new DomainError(DomainErrorCode.InvalidPayloadHash);
    if (!Object.values(Kind).includes(input.kind))
      throw new DomainError(DomainErrorCode.InvalidTransactionKind);
    if (
      input.money.isNegative() ||
      (input.kind !== Kind.Loss && !input.money.isPositive())
    )
      throw new DomainError(DomainErrorCode.InvalidTransactionAmount);
    if (input.kind !== Kind.Opening) {
      assertIdentifier(input.roundId ?? '');
      assertIdentifier(input.gameId ?? '');
    }
    const required = input.kind === Kind.Refund || input.kind === Kind.Rollback;
    if (required && !input.referenceExternalTransactionId)
      throw new DomainError(DomainErrorCode.ReferenceRequired);
    if (input.referenceExternalTransactionId !== undefined) {
      assertIdentifier(input.referenceExternalTransactionId);
      if (![Kind.Win, Kind.Refund, Kind.Rollback].includes(input.kind))
        throw new DomainError(DomainErrorCode.ReferenceNotAllowed);
      if (input.referenceExternalTransactionId === input.externalTransactionId)
        throw new DomainError(DomainErrorCode.SelfReference);
    }
    return new WagerTransaction({ ...input, status: Status.Pending });
  }
  static rehydrate(state: WagerTransactionState): WagerTransaction {
    return new WagerTransaction(state);
  }

  get id() {
    return this.#state.id;
  }
  get providerId() {
    return this.#state.providerId;
  }
  get externalTransactionId() {
    return this.#state.externalTransactionId;
  }
  get idempotencyKey() {
    return this.#state.idempotencyKey;
  }
  get payloadHash() {
    return this.#state.payloadHash;
  }
  get walletId() {
    return this.#state.walletId;
  }
  get playerId() {
    return this.#state.playerId;
  }
  get roundId() {
    return this.#state.roundId;
  }
  get gameId() {
    return this.#state.gameId;
  }
  get kind() {
    return this.#state.kind;
  }
  get money() {
    return this.#state.money;
  }
  get referenceExternalTransactionId() {
    return this.#state.referenceExternalTransactionId;
  }
  get createdAt() {
    return copyDate(this.#state.createdAt);
  }
  get status() {
    return this.#state.status;
  }
  get referenceTransactionId() {
    return this.#state.referenceTransactionId;
  }
  get failureCode() {
    return this.#state.failureCode;
  }
  get result() {
    return this.#state.result;
  }
  get processedAt() {
    return this.#state.processedAt && copyDate(this.#state.processedAt);
  }
  get terminalAt() {
    return this.#state.terminalAt && copyDate(this.#state.terminalAt);
  }

  isTerminal(): boolean {
    return [Status.Processed, Status.Rejected, Status.Failed].includes(
      this.status,
    );
  }
  affectsBalance(): boolean {
    return this.kind !== Kind.Loss;
  }
  requiresReference(): boolean {
    return this.kind === Kind.Refund || this.kind === Kind.Rollback;
  }
  matchesPayload(hash: string): boolean {
    return this.payloadHash === hash;
  }
  assertMutable(): void {
    if (this.isTerminal()) throw new InvalidTransactionStateError();
  }

  assertWallet(wallet: {
    id: string;
    playerId: string;
    currency: string;
  }): void {
    if (wallet.id !== this.walletId)
      throw new DomainError(DomainErrorCode.WalletMismatch);
    if (wallet.playerId !== this.playerId)
      throw new DomainError(TransactionFailureCode.PlayerMismatch);
    if (wallet.currency !== this.money.currency)
      throw new DomainError(TransactionFailureCode.CurrencyMismatch);
  }

  ledgerDirectionFor(
    reference?: WagerTransaction,
  ): LedgerDirection | undefined {
    if (this.referenceExternalTransactionId) this.validateReference(reference);
    switch (this.kind) {
      case Kind.Bet:
        return LedgerDirection.Debit;
      case Kind.Opening:
      case Kind.Win:
      case Kind.Refund:
        return LedgerDirection.Credit;
      case Kind.Loss:
        return undefined;
      case Kind.Rollback:
        return reference!.kind === Kind.Bet
          ? LedgerDirection.Credit
          : LedgerDirection.Debit;
    }
  }
  private validateReference(reference?: WagerTransaction): void {
    if (!reference)
      throw new DomainError(TransactionFailureCode.ReferenceNotFound);
    if (reference.id === this.id)
      throw new DomainError(DomainErrorCode.SelfReference);
    if (
      reference.externalTransactionId !== this.referenceExternalTransactionId ||
      reference.providerId !== this.providerId ||
      reference.walletId !== this.walletId ||
      reference.playerId !== this.playerId ||
      reference.roundId !== this.roundId ||
      reference.money.currency !== this.money.currency
    )
      throw new DomainError(TransactionFailureCode.ReferenceContextMismatch);
    if (reference.status !== Status.Processed)
      throw new DomainError(TransactionFailureCode.ReferenceNotProcessed);
    const allowed =
      this.kind === Kind.Rollback
        ? [Kind.Bet, Kind.Win, Kind.Refund]
        : [Kind.Bet];
    if (!allowed.includes(reference.kind))
      throw new DomainError(TransactionFailureCode.InvalidReferenceKind);
    if (this.requiresReference() && !this.money.equals(reference.money))
      throw new DomainError(TransactionFailureCode.ReferenceAmountMismatch);
  }

  markPendingReference(): void {
    this.assertMutable();
    if (!this.referenceExternalTransactionId)
      throw new DomainError(DomainErrorCode.ReferenceRequired);
    this.#state = Object.freeze({
      ...this.#state,
      status: Status.PendingReference,
    });
  }
  markProcessed(
    referenceTransactionId: string | undefined,
    result: TransactionResult,
    at: Date,
  ): void {
    this.assertMutable();
    if (
      Boolean(this.referenceExternalTransactionId) !==
      Boolean(referenceTransactionId)
    )
      throw new DomainError(DomainErrorCode.InvalidResolvedReference);
    if (referenceTransactionId === this.id)
      throw new DomainError(DomainErrorCode.SelfReference);
    if (result.balance.currency !== this.money.currency)
      throw new DomainError(TransactionFailureCode.CurrencyMismatch);
    this.finish(Status.Processed, result, at, { referenceTransactionId });
  }
  reject(
    code: TransactionFailureCode,
    result: TransactionResult,
    at: Date,
  ): void {
    this.finish(Status.Rejected, result, at, { failureCode: code });
  }
  fail(
    code: TransactionFailureCode,
    result: TransactionResult,
    at: Date,
  ): void {
    this.finish(Status.Failed, result, at, { failureCode: code });
  }
  private finish(
    status: Status,
    result: TransactionResult,
    at: Date,
    changes: Partial<WagerTransactionState>,
  ): void {
    this.assertMutable();
    assertVersion(result.walletVersion);
    if (result.balance.isNegative())
      throw new DomainError(DomainErrorCode.NegativeResultBalance);
    const time = copyDate(at);
    if (time < this.#state.createdAt)
      throw new DomainError(DomainErrorCode.InvalidTransitionTime);
    if (
      status !== Status.Processed &&
      !Object.values(TransactionFailureCode).includes(changes.failureCode!)
    )
      throw new DomainError(DomainErrorCode.InvalidFailureCode);
    this.#state = Object.freeze({
      ...this.#state,
      ...changes,
      status,
      result: Object.freeze({ ...result }),
      terminalAt: time,
      processedAt: status === Status.Processed ? time : undefined,
    });
  }
}
