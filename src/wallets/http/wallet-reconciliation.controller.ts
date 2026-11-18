import { WalletHttpExceptionFilter } from './wallet-http-exception.filter.js';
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
  UseFilters,
} from '@nestjs/common';
import type { Response } from 'express';
import { correlationId } from '../../common/http/correlation-id.js';
import { ReconcileWalletService } from '../application/reconcile-wallet.service.js';
import { walletIdSchema } from './wallet-query.schema.js';

@Controller('wallets')
@UseFilters(WalletHttpExceptionFilter)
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
    const result = await this.reconcile.execute(walletId);
    this.metrics.increment(CounterName.ReconciliationChecks);
    if (!result.consistent)
      this.metrics.increment(CounterName.ReconciliationDiscrepancies);
    const completion = {
      event: 'wallet.reconciliation.completed',
      ...context,
      consistent: result.consistent,
    };
    if (result.consistent) this.logger.log(completion);
    else this.logger.error(completion);
    return result;
  }
}
