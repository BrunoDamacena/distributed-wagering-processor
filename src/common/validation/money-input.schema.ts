import { z } from 'zod';

/** External BRL policy; domain Money remains currency-aware and exact. */
export const moneyInputSchema = z.strictObject({
  amount: z
    .string()
    .max(21)
    .regex(/^(0|[1-9]\d{0,17})(\.\d{1,2})?$/)
    .refine(
      (value) => value.trim() === value,
      'Amount must not contain whitespace',
    ),
  currency: z.literal('BRL'),
});
