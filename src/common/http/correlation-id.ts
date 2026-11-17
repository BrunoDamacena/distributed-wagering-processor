import type { Response } from 'express';
import { randomUUID } from 'node:crypto';

export function correlationId(response: Response): string {
  if (typeof response.locals.correlationId !== 'string') {
    response.locals.correlationId = randomUUID();
    response.setHeader('X-Correlation-Id', response.locals.correlationId);
  }
  return response.locals.correlationId as string;
}
