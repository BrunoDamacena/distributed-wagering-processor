import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import {
  encodeLedgerCursor,
  decodeLedgerCursor,
} from '../src/wallets/application/ledger-cursor.js';
import {
  ledgerQuerySchema,
  walletIdSchema,
} from '../src/wallets/http/wallet-query.schema.js';
import {
  WalletApplicationError,
  WalletApplicationErrorCode as Code,
} from '../src/wallets/application/wallet-application-error.js';

describe('wallet query contracts', () => {
  test('uses numeric default/bounded limits and canonical wallet UUIDs', () => {
    expect(ledgerQuerySchema.parse({})).toEqual({ limit: 50 });
    expect(ledgerQuerySchema.parse({ limit: '1' }).limit).toBe(1);
    expect(ledgerQuerySchema.parse({ limit: '100' }).limit).toBe(100);
    const id = randomUUID();
    expect(walletIdSchema.parse(id.toUpperCase())).toBe(id);
    for (const input of [
      { limit: '101' },
      { limit: '0' },
      { limit: '1e2' },
      { limit: ['1', '2'] },
      { offset: '1' },
      { cursor: '' },
    ]) {
      expect(ledgerQuerySchema.safeParse(input).success).toBe(false);
    }
  });
  test('cursor positions survive encoding and are bound to a wallet', () => {
    const walletId = randomUUID();
    for (const position of [1, 2, 50, 2147483647]) {
      const token = encodeLedgerCursor(walletId, position);
      expect(token).toMatch(/^[A-Za-z0-9_-]+$/);
      expect(decodeLedgerCursor(token, walletId)).toBe(position);
      expect(() => decodeLedgerCursor(token, randomUUID())).toThrow(
        new WalletApplicationError(Code.InvalidLedgerCursor, 'query'),
      );
    }
  });
  test('rejects malformed cursor shapes and unsupported protocol versions', () => {
    const walletId = randomUUID();
    const encode = (value: unknown) =>
      Buffer.from(JSON.stringify(value)).toString('base64url');
    for (const token of [
      '%',
      'garbage',
      'a'.repeat(513),
      encode(null),
      encode({}),
      encode({ version: 2, walletId, afterVersion: 1 }),
      encode({ version: 1, walletId, afterVersion: 0 }),
      encode({ version: 1, walletId, afterVersion: 1.5 }),
      encode({ version: 1, walletId, afterVersion: 2147483648 }),
      encode({ version: 1, walletId, afterVersion: 1, extra: true }),
    ]) {
      expect(() => decodeLedgerCursor(token, walletId)).toThrow(
        new WalletApplicationError(Code.InvalidLedgerCursor, 'query'),
      );
    }
  });
});
