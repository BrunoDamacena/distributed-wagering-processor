import {
  MetricsService,
  CounterName,
} from '../../observability/metrics.service.js';
import {
  Controller,
  HttpCode,
  HttpStatus,
  Logger,
  Param,
  Post,
  Res,
  StandardSchemaValidationPipe,
  UsePipes,
} from '@nestjs/common';
import type { Response } from 'express';
import { correlationId } from '../../common/http/correlation-id.js';
import { WalletNotFoundException } from '../../common/exceptions/wallet-not-found.exception.js';
import { InfrastructureUnavailableException } from '../../common/exceptions/infrastructure-unavailable.exception.js';
import { FinancialPersistenceException } from '../../common/exceptions/financial-persistence.exception.js';
import { ReconcileWalletService } from '../application/reconcile-wallet.service.js';
import {
  WalletReadError,
  WalletReadErrorCode,
} from '../application/wallet-read-error.js';
import { walletIdSchema } from './wallet-query.schema.js';

@Controller('wallets')
@UsePipes(new StandardSchemaValidationPipe())
export class WalletReconciliationController {
  private readonly logger = new Logger(WalletReconciliationController.name);
  constructor(
    private readonly reconcile: ReconcileWalletService,
    private readonly metrics: MetricsService,
  ) {}

  @Post(':walletId/reconciliation')
  @HttpCode(HttpStatus.OK)
  async run(
    @Param('walletId', { schema: walletIdSchema }) walletId: string,
    @Res({ passthrough: true }) response: Response,
  ) {
    const context = { walletId, correlationId: correlationId(response) };
    try {
      const result = await this.reconcile.execute(walletId);
      this.metrics.increment(CounterName.ReconciliationChecks);
      if (!result.consistent)
        this.metrics.increment(CounterName.ReconciliationDiscrepancies);
      const measurement = {
        event: 'wallet.reconciliation.completed',
        ...context,
        consistent: result.consistent,
        metrics: {
          wallet_reconciliation_checks_total: 1,
          wallet_reconciliation_discrepancies_total: result.consistent ? 0 : 1,
        },
      };
      if (result.consistent) this.logger.log(measurement);
      else this.logger.error(measurement);
      return result;
    } catch (error) {
      if (
        error instanceof WalletReadError &&
        error.code === WalletReadErrorCode.NotFound
      )
        throw new WalletNotFoundException();
      this.logger.error({
        event: 'wallet.reconciliation.failed',
        ...context,
        diagnosticCode:
          error instanceof WalletReadError ? error.diagnosticCode : undefined,
      });
      if (
        error instanceof WalletReadError &&
        error.code === WalletReadErrorCode.Unavailable
      )
        throw new InfrastructureUnavailableException(
          'Wallet reconciliation is temporarily unavailable',
        );
      throw new FinancialPersistenceException('Wallet reconciliation failed');
    }
  }
}
