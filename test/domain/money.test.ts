import { describe, expect, test } from 'bun:test';
import { Decimal } from 'decimal.js';
import { Money, type MoneyProps } from '../../src/shared/domain/money.js';

const brl = (amount: string) => Money.from({ amount, currency: 'BRL' });

describe('Money', () => {
  test('normalizes decimal input and serializes money only as strings', () => {
    for (const amount of ['25', '25.0', '25.00'])
      expect(brl(amount).toJSON()).toEqual({
        amount: '25.00',
        currency: 'BRL',
      });
    expect(JSON.stringify(brl('0.01'))).toBe(
      '{"amount":"0.01","currency":"BRL"}',
    );
    expect(Money.zero('BRL').isZero()).toBe(true);
  });
  test('preserves cents beyond the safe integer range and at the maximum', () => {
    expect(brl('9007199254740992.01').add(brl('0.02')).toString()).toBe(
      '9007199254740992.03',
    );
    expect(brl('999999999999999999.98').add(brl('0.01')).toString()).toBe(
      '999999999999999999.99',
    );
    expect(() => brl('999999999999999999.99').add(brl('0.01'))).toThrow(
      'MONEY_RANGE_EXCEEDED',
    );
  });
  test('arithmetic is immutable, exact and permits internal signed differences', () => {
    const original = brl('0.10');
    expect(original.add(brl('0.20')).toString()).toBe('0.30');
    expect(original.toString()).toBe('0.10');
    const difference = original.subtract(brl('0.20'));
    expect(difference.isNegative()).toBe(true);
    expect(difference.toString()).toBe('-0.10');
    expect(difference.negate().equals(original)).toBe(true);
    expect(original.isLessThan(brl('0.20'))).toBe(true);
    expect(original.isPositive()).toBe(true);
    expect(Money.rehydrate(difference.toJSON()).equals(difference)).toBe(true);
  });
  test('uses isolated Decimal configuration', () => {
    const precision = Decimal.precision;
    try {
      Decimal.set({ precision: 2 });
      expect(brl('123456.78').add(brl('0.01')).toString()).toBe('123456.79');
    } finally {
      Decimal.set({ precision });
    }
  });
  for (const amount of [
    '',
    ' ',
    'NaN',
    'Infinity',
    '-Infinity',
    '1e2',
    '1E+2',
    '-1.00',
    '-0.00',
    '+1',
    '.5',
    '1.',
    '01.00',
    '1.001',
    '1.000',
    '1000000000000000000.00',
    '1,00',
    ' 1.00',
    '1.00\n',
  ]) {
    test(`rejects invalid amount ${JSON.stringify(amount)} without rounding`, () => {
      expect(() => brl(amount)).toThrow();
    });
  }
  test('rejects non-string amounts and unsupported currencies', () => {
    expect(() =>
      Money.from({ amount: 25, currency: 'BRL' } as unknown as MoneyProps),
    ).toThrow('INVALID_MONEY');
    for (const currency of ['brl', 'ZZZ', '', 'BR'])
      expect(() => Money.from({ amount: '1', currency })).toThrow(
        'INVALID_CURRENCY',
      );
  });
  test('rejects every cross-currency arithmetic/comparison operation', () => {
    const usd = Money.from({ amount: '1', currency: 'USD' });
    for (const operation of [
      () => brl('1').add(usd),
      () => brl('1').subtract(usd),
      () => brl('1').equals(usd),
      () => brl('1').isLessThan(usd),
    ]) {
      expect(operation).toThrow('CURRENCY_MISMATCH');
    }
  });
});
