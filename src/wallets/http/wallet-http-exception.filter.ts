import {
  Catch,
  HttpStatus,
  Logger,
  type ArgumentsHost,
  type ExceptionFilter,
} from '@nestjs/common';
import type { Response } from 'express';
import { correlationId } from '../../common/http/correlation-id.js';
import { InvalidInitialBalanceException } from '../../common/exceptions/invalid-initial-balance.exception.js';
import { InvalidLedgerCursorException } from '../../common/exceptions/invalid-ledger-cursor.exception.js';
import { WalletAlreadyExistsException } from '../../common/exceptions/wallet-already-exists.exception.js';
import { WalletNotFoundException } from '../../common/exceptions/wallet-not-found.exception.js';
import { InfrastructureUnavailableException } from '../../common/exceptions/infrastructure-unavailable.exception.js';
import { FinancialPersistenceException } from '../../common/exceptions/financial-persistence.exception.js';
import {
  WalletApplicationError,
  WalletApplicationErrorCode as Code,
  type WalletOperation,
} from '../application/wallet-application-error.js';

const failureMessages = {
  creation: {
    unavailable: 'Wallet creation is temporarily unavailable',
    failed: 'Wallet creation failed',
  },
  query: {
    unavailable: 'Wallet queries are temporarily unavailable',
    failed: 'Wallet query failed',
  },
  reconciliation: {
    unavailable: 'Wallet reconciliation is temporarily unavailable',
    failed: 'Wallet reconciliation failed',
  },
} satisfies Record<WalletOperation, { unavailable: string; failed: string }>;

function toHttpException(error: WalletApplicationError) {
  switch (error.code) {
    case Code.NotFound:
      return new WalletNotFoundException();
    case Code.AlreadyExists:
      return new WalletAlreadyExistsException();
    case Code.InvalidInitialBalance:
      return new InvalidInitialBalanceException(error.diagnosticCode);
    case Code.InvalidLedgerCursor:
      return new InvalidLedgerCursorException();
    case Code.Unavailable:
      return new InfrastructureUnavailableException(
        failureMessages[error.operation].unavailable,
      );
    case Code.PersistenceFailure:
      return new FinancialPersistenceException(
        failureMessages[error.operation].failed,
      );
  }
}

@Catch(WalletApplicationError)
export class WalletHttpExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(WalletHttpExceptionFilter.name);

  catch(error: WalletApplicationError, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const response = http.getResponse<Response>();
    const exception = toHttpException(error);
    if (exception.getStatus() >= HttpStatus.INTERNAL_SERVER_ERROR) {
      this.logger.error({
        event: `wallet.${error.operation}.failed`,
        correlationId: correlationId(response),
        walletId: http.getRequest<{ params: { walletId?: string } }>().params
          .walletId,
        code: error.code,
        diagnosticCode: error.diagnosticCode,
      });
    }
    response.status(exception.getStatus()).json(exception.getResponse());
  }
}
