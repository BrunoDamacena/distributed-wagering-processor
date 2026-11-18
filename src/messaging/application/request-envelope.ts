import { z } from 'zod';
import {
  identifierSchema,
  correlationIdSchema,
} from '../../common/validation/request-primitives.schema.js';
import { submitWagerSchema } from '../../wagering/application/wager-command.js';

export const requestEnvelopeSchema = z.strictObject({
  messageId: identifierSchema,
  type: z.literal('WagerTransactionRequested'),
  occurredAt: z.iso.datetime({ offset: true }),
  correlationId: correlationIdSchema.optional(),
  data: submitWagerSchema,
});
