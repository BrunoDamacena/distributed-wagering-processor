import {
  Catch,
  HttpException,
  HttpStatus,
  Logger,
  type ExceptionFilter,
  type ArgumentsHost,
} from '@nestjs/common';
import type { Response } from 'express';
import {
  WagerApplicationError,
  WagerApplicationErrorCode as Code,
} from '../application/wager-application-error.js';
import { correlationId } from '../../common/http/correlation-id.js';

const responses: Record<Code, { status: number; message: string }> = {
  [Code.InboxPayloadConflict]: {
    status: HttpStatus.CONFLICT,
    message: 'Message identity conflicts with an existing delivery',
  },
  [Code.InvalidRequest]: {
    status: HttpStatus.BAD_REQUEST,
    message: 'Invalid wager request or missing Idempotency-Key',
  },
  [Code.WalletNotFound]: {
    status: HttpStatus.NOT_FOUND,
    message: 'Wallet not found',
  },
  [Code.TransactionNotFound]: {
    status: HttpStatus.NOT_FOUND,
    message: 'Transaction not found',
  },
  [Code.IdempotencyConflict]: {
    status: HttpStatus.CONFLICT,
    message:
      'Idempotency key or operation identity conflicts with an existing transaction',
  },
  [Code.InfrastructureUnavailable]: {
    status: HttpStatus.SERVICE_UNAVAILABLE,
    message: 'Wagering is temporarily unavailable',
  },
  [Code.PersistenceFailure]: {
    status: HttpStatus.INTERNAL_SERVER_ERROR,
    message: 'Wager processing failed',
  },
};
@Catch()
export class WagerHttpExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(WagerHttpExceptionFilter.name);
  catch(error: unknown, host: ArgumentsHost): void {
    const response = host.switchToHttp().getResponse<Response>();
    if (error instanceof HttpException) {
      response.status(error.getStatus()).json(error.getResponse());
      return;
    }
    const code =
      error instanceof WagerApplicationError
        ? error.code
        : Code.PersistenceFailure;
    const { status, message } = responses[code];
    if (status >= HttpStatus.INTERNAL_SERVER_ERROR)
      this.logger.error({
        event: 'wager.request.failed',
        correlationId: correlationId(response),
        code,
        diagnosticCode:
          error instanceof WagerApplicationError
            ? error.diagnosticCode
            : undefined,
      });
    response.status(status).json({ statusCode: status, code, message });
  }
}
