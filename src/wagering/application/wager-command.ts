import { z } from 'zod';
import { moneyInputSchema } from '../../common/validation/money-input.schema.js';
import { WagerTransactionKind as Kind } from '../domain/wager-types.js';

const identifier = z
  .string()
  .min(1)
  .max(128)
  .refine((value) => value.trim().length > 0);
const uuid = z.uuid().transform((value) => value.toLowerCase());
const businessFields = {
  providerId: identifier.refine(
    (value) => value !== '__internal__',
    'Provider is reserved',
  ),
  externalTransactionId: identifier,
  playerId: uuid,
  walletId: uuid,
  roundId: identifier,
  gameId: identifier,
  kind: z.enum([Kind.Bet, Kind.Win, Kind.Loss, Kind.Refund, Kind.Rollback]),
  money: moneyInputSchema,
  referenceExternalTransactionId: identifier.optional(),
};
function checkRules(
  data: z.infer<typeof wagerBusinessSchema>,
  ctx: z.RefinementCtx,
) {
  const reference = data.referenceExternalTransactionId;
  if ([Kind.Refund, Kind.Rollback].includes(data.kind) && !reference)
    ctx.addIssue({
      code: 'custom',
      path: ['referenceExternalTransactionId'],
      message: 'Reference is required',
    });
  if (reference && ![Kind.Win, Kind.Refund, Kind.Rollback].includes(data.kind))
    ctx.addIssue({
      code: 'custom',
      path: ['referenceExternalTransactionId'],
      message: 'Reference is not allowed',
    });
  if (reference === data.externalTransactionId)
    ctx.addIssue({
      code: 'custom',
      path: ['referenceExternalTransactionId'],
      message: 'Self reference is not allowed',
    });
  if (data.kind !== Kind.Loss && /^0(?:\.0{1,2})?$/.test(data.money.amount))
    ctx.addIssue({
      code: 'custom',
      path: ['money', 'amount'],
      message: 'Amount must be positive',
    });
}
export const wagerBusinessSchema = z.strictObject(businessFields);
export const wagerBodySchema = wagerBusinessSchema.superRefine(checkRules);
export const submitWagerSchema = z
  .strictObject({
    ...businessFields,
    idempotencyKey: z
      .string()
      .min(1)
      .max(256)
      .refine(
        (value) =>
          value.trim().length > 0 && !value.startsWith('__internal__:'),
      ),
  })
  .superRefine(checkRules);
export type WagerCommand = z.infer<typeof submitWagerSchema>;
