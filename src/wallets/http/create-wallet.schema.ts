import { z } from 'zod';
import { moneyInputSchema } from '../../common/validation/money-input.schema.js';

export const createWalletSchema = z.strictObject({
  playerId: z.uuid().transform((value) => value.toLowerCase()),
  initialBalance: moneyInputSchema,
});
export type CreateWalletInput = z.infer<typeof createWalletSchema>;
