import { z } from 'zod';
import { normalizedUuidSchema } from '../../common/validation/request-primitives.schema.js';

export const walletIdSchema = normalizedUuidSchema;
export const ledgerQuerySchema = z.strictObject({
  cursor: z.string().min(1).max(512).optional(),
  limit: z
    .string()
    .regex(/^[1-9]\d{0,2}$/)
    .transform(Number)
    .pipe(z.number().int().max(100))
    .default(50),
});
export type LedgerQuery = z.infer<typeof ledgerQuerySchema>;
