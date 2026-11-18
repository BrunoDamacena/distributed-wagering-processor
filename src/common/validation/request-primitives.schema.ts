import { z } from 'zod';

export const normalizedUuidSchema = z
  .uuid()
  .transform((value) => value.toLowerCase());

export const identifierSchema = z
  .string()
  .min(1)
  .max(128)
  .refine((value) => value.trim().length > 0);

export const CORRELATION_ID_PATTERN = /^[a-zA-Z0-9._:-]{1,128}$/;
export const correlationIdSchema = z.string().regex(CORRELATION_ID_PATTERN);
