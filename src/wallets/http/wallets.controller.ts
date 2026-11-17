import {
  Body,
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
  constructor(private readonly createWallet: CreateWalletService) {}
  @Post()
  create(
    @Body({ schema: createWalletSchema }) input: CreateWalletInput,
    @Res({ passthrough: true }) response: Response,
  ) {
    // for tracing
    const correlationId =
      typeof response.locals.correlationId === 'string'
        ? response.locals.correlationId
        : randomUUID();
    return this.createWallet.execute(input, correlationId);
  }
}
