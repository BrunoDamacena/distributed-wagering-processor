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
} from '@nestjs/common';
import type { Response } from 'express';
import { randomUUID } from 'node:crypto';
import { CreateWalletService } from '../application/create-wallet.service.js';
import {
  createWalletSchema,
  type CreateWalletInput,
} from './create-wallet.schema.js';

@Controller('wallets')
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
    return this.createWallet.execute(input, this.correlationId(response));
  }

  @Get(':walletId')
  get(
    @Param('walletId', { schema: walletIdSchema }) walletId: string,
    @Res({ passthrough: true }) response: Response,
  ) {
    return this.queries.getWallet(walletId, this.correlationId(response));
  }

  @Get(':walletId/ledger')
  ledger(
    @Param('walletId', { schema: walletIdSchema }) walletId: string,
    @Query({ schema: ledgerQuerySchema }) query: LedgerQuery,
    @Res({ passthrough: true }) response: Response,
  ) {
    return this.queries.getLedger(
      walletId,
      query,
      this.correlationId(response),
    );
  }

  private correlationId(response: Response): string {
    return typeof response.locals.correlationId === 'string'
      ? response.locals.correlationId
      : randomUUID();
  }
}
