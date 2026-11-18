import { z } from 'zod';
import { submitWagerSchema } from '../../wagering/application/wager-command.js';

export const requestEnvelopeSchema = z.strictObject({
  messageId: z
    .string()
    .min(1)
    .max(128)
    .refine((value) => value.trim().length > 0),
  type: z.literal('WagerTransactionRequested'),
  occurredAt: z.iso.datetime({ offset: true }),
  correlationId: z
    .string()
    .regex(/^[a-zA-Z0-9._:-]{1,128}$/)
    .optional(),
  data: submitWagerSchema,
});
