import { Injectable, Logger, NestMiddleware } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { CORRELATION_ID_PATTERN } from '../common/validation/request-primitives.schema.js';
import type { Request, Response, NextFunction } from 'express';

@Injectable()
export class RequestLoggingMiddleware implements NestMiddleware {
  private readonly logger = new Logger('HTTP');

  use(req: Request, res: Response, next: NextFunction): void {
    const supplied = req.header('x-correlation-id');
    const correlationId =
      supplied && CORRELATION_ID_PATTERN.test(supplied)
        ? supplied
        : randomUUID();
    res.locals.correlationId = correlationId;
    res.setHeader('X-Correlation-Id', correlationId);
    const start = performance.now();
    res.once('finish', () =>
      this.logger.log({
        event: 'http.request.completed',
        correlationId,
        method: req.method,
        statusCode: res.statusCode,
        durationMs: Math.round((performance.now() - start) * 100) / 100,
      }),
    );
    next();
  }
}
