import { WalletHttpExceptionFilter } from './wallet-http-exception.filter.js';
import { WalletQueryService } from '../application/wallet-query.service.js';
import {
  walletIdSchema,
  ledgerQuerySchema,
  type LedgerQuery,
} from './wallet-query.schema.js';
import {
  Body,
  Get,
  Param,
  Query,
  Controller,
  Post,
  Res,
  StandardSchemaValidationPipe,
  UsePipes,
  UseFilters,
} from '@nestjs/common';
import type { Response } from 'express';
import { correlationId } from '../../common/http/correlation-id.js';
import { CreateWalletService } from '../application/create-wallet.service.js';
import {
  createWalletSchema,
  type CreateWalletInput,
} from './create-wallet.schema.js';

@Controller('wallets')
@UseFilters(WalletHttpExceptionFilter)
@UsePipes(new StandardSchemaValidationPipe())
export class WalletsController {
  constructor(
    private readonly createWallet: CreateWalletService,
    private readonly queries: WalletQueryService,
  ) {}
  @Post()
  create(
    @Body({ schema: createWalletSchema }) input: CreateWalletInput,
    @Res({ passthrough: true }) response: Response,
  ) {
    return this.createWallet.execute(input, correlationId(response));
  }

  @Get(':walletId')
  get(@Param('walletId', { schema: walletIdSchema }) walletId: string) {
    return this.queries.getWallet(walletId);
  }

  @Get(':walletId/ledger')
  ledger(
    @Param('walletId', { schema: walletIdSchema }) walletId: string,
    @Query({ schema: ledgerQuerySchema }) query: LedgerQuery,
  ) {
    return this.queries.getLedger(walletId, query);
  }
}
