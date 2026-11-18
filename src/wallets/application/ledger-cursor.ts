import { z } from 'zod';
import { normalizedUuidSchema } from '../../common/validation/request-primitives.schema.js';
import {
  WalletApplicationError,
  WalletApplicationErrorCode,
} from './wallet-application-error.js';

const cursorSchema = z.strictObject({
  version: z.literal(1),
  walletId: normalizedUuidSchema,
  afterVersion: z.number().int().min(1).max(2147483647),
});

export function encodeLedgerCursor(
  walletId: string,
  afterVersion: number,
): string {
  return Buffer.from(
    JSON.stringify({ version: 1, walletId, afterVersion }),
  ).toString('base64url');
}
export function decodeLedgerCursor(token: string, walletId: string): number {
  try {
    if (token.length > 512 || !/^[A-Za-z0-9_-]+$/.test(token))
      throw new Error();
    const bytes = Buffer.from(token, 'base64url');
    if (bytes.toString('base64url') !== token) throw new Error();
    const cursor = cursorSchema.parse(JSON.parse(bytes.toString('utf8')));
    if (cursor.walletId !== walletId) throw new Error();
    return cursor.afterVersion;
  } catch {
    throw new WalletApplicationError(
      WalletApplicationErrorCode.InvalidLedgerCursor,
      'query',
    );
  }
}
