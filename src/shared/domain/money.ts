import { TransactionFailureCode } from './transaction-failure-code.js';
import { DomainErrorCode } from './domain-error-code.js';
import { Decimal } from 'decimal.js';
import { DomainError } from './domain-error.js';

export interface MoneyProps {
  amount: string;
  currency: string;
}
// At most 20 significant digits per operand, 21 in a sum. Never round cents.
const ExactDecimal = Decimal.clone({ precision: 48 });
const limit = new ExactDecimal('1000000000000000000');
const currencies = new Set(Intl.supportedValuesOf('currency'));

export class Money {
  readonly #value: Decimal;
  private constructor(
    value: Decimal,
    public readonly currency: string,
  ) {
    if (
      !value.isFinite() ||
      value.abs().gte(limit) ||
      value.decimalPlaces() > 2
    ) {
      throw new DomainError(DomainErrorCode.MoneyRangeExceeded);
    }
    this.#value = value;
    Object.freeze(this);
  }

  static from(props: MoneyProps): Money {
    return Money.parse(props, false);
  }
  /** Storage/internal signed values; does not perform business transition validation. */
  static rehydrate(props: MoneyProps): Money {
    return Money.parse(props, true);
  }
  static zero(currency: string): Money {
    return Money.from({ amount: '0.00', currency });
  }

  private static parse(props: MoneyProps, signed: boolean): Money {
    const pattern = signed
      ? /^-?(0|[1-9]\d{0,17})(\.\d{1,2})?$/
      : /^(0|[1-9]\d{0,17})(\.\d{1,2})?$/;
    if (
      !props ||
      typeof props.amount !== 'string' ||
      props.amount.trim() !== props.amount ||
      !pattern.test(props.amount)
    ) {
      throw new DomainError(DomainErrorCode.InvalidMoney);
    }
    if (typeof props.currency !== 'string' || !currencies.has(props.currency)) {
      throw new DomainError(DomainErrorCode.InvalidCurrency);
    }
    return new Money(new ExactDecimal(props.amount), props.currency);
  }

  add(other: Money): Money {
    this.assertSameCurrency(other);
    return new Money(this.#value.add(other.#value), this.currency);
  }
  subtract(other: Money): Money {
    this.assertSameCurrency(other);
    return new Money(this.#value.sub(other.#value), this.currency);
  }
  negate(): Money {
    return new Money(this.#value.negated(), this.currency);
  }
  isZero(): boolean {
    return this.#value.isZero();
  }
  isPositive(): boolean {
    return this.#value.gt('0');
  }
  isNegative(): boolean {
    return this.#value.lt('0');
  }
  isLessThan(other: Money): boolean {
    this.assertSameCurrency(other);
    return this.#value.lt(other.#value);
  }
  equals(other: Money): boolean {
    this.assertSameCurrency(other);
    return this.#value.eq(other.#value);
  }
  toJSON(): MoneyProps {
    return { amount: this.toString(), currency: this.currency };
  }
  toString(): string {
    return this.#value.toFixed(2);
  }
  private assertSameCurrency(other: Money): void {
    if (this.currency !== other.currency)
      throw new DomainError(TransactionFailureCode.CurrencyMismatch);
  }
}
