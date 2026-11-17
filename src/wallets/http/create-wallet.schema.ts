import { z } from 'zod';

export const createWalletSchema = z.strictObject({
  playerId: z.uuid().transform((value) => value.toLowerCase()),
  initialBalance: z.strictObject({
    amount: z
      .string()
      .max(21)
      .regex(/^(0|[1-9]\d{0,17})(\.\d{1,2})?$/)
      .refine(
        (value) => value.trim() === value,
        'Amount must not contain whitespace',
      ),
    currency: z.literal('BRL'),
  }),
});
export type CreateWalletInput = z.infer<typeof createWalletSchema>;
