import { z } from 'zod';
import { normalizedUuidSchema } from '../../common/validation/request-primitives.schema.js';
import { moneyInputSchema } from '../../common/validation/money-input.schema.js';

export const createWalletSchema = z.strictObject({
  playerId: normalizedUuidSchema,
  initialBalance: moneyInputSchema,
});
export type CreateWalletInput = z.infer<typeof createWalletSchema>;
