import {
  Body,
  Controller,
  Get,
  Headers,
  HttpStatus,
  Logger,
  Param,
  Post,
  Res,
  StandardSchemaValidationPipe,
  UseFilters,
  UsePipes,
} from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';
import { ProcessWagerService } from '../application/process-wager.service.js';
import { WagerQueryService } from '../application/wager-query.service.js';
import { wagerBodySchema } from '../application/wager-command.js';
import type { z as Zod } from 'zod';
import { WagerTransactionStatus as Status } from '../domain/wager-types.js';
import { WagerHttpExceptionFilter } from './wager-http-exception.filter.js';
import { correlationId } from '../../common/http/correlation-id.js';

const uuid = z.uuid().transform((value) => value.toLowerCase());
const externalIdentifier = z
  .string()
  .min(1)
  .max(128)
  .refine((value) => value.trim().length > 0);
@Controller()
@UseFilters(WagerHttpExceptionFilter)
@UsePipes(new StandardSchemaValidationPipe())
export class WageringController {
  private readonly logger = new Logger(WageringController.name);
  constructor(
    private readonly processor: ProcessWagerService,
    private readonly queries: WagerQueryService,
  ) {}
  @Post('wagering/transactions')
  async submit(
    @Body({ schema: wagerBodySchema }) body: Zod.infer<typeof wagerBodySchema>,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Res({ passthrough: true }) response: Response,
  ) {
    const context = { correlationId: correlationId(response) };
    const result = await this.processor.execute(
      { ...body, idempotencyKey },
      context,
    );
    response.status(
      result.status === Status.Processed
        ? HttpStatus.OK
        : result.status === Status.Rejected
          ? HttpStatus.UNPROCESSABLE_ENTITY
          : result.status === Status.Failed
            ? HttpStatus.INTERNAL_SERVER_ERROR
            : HttpStatus.ACCEPTED,
    );
    this.logger.log({
      event: 'wager.completed',
      ...context,
      transactionId: result.transactionId,
      providerId: body.providerId,
      walletId: body.walletId,
      status: result.status,
      failureCode: result.failureCode,
      idempotentReplay: result.idempotentReplay,
    });
    return result;
  }
  @Get('wagering/transactions/:transactionId')
  byId(@Param('transactionId', { schema: uuid }) transactionId: string) {
    return this.queries.byId(transactionId);
  }
  @Get('providers/:providerId/wagering/transactions/:externalTransactionId')
  byExternal(
    @Param('providerId', { schema: externalIdentifier }) providerId: string,
    @Param('externalTransactionId', { schema: externalIdentifier })
    externalId: string,
  ) {
    return this.queries.byExternal(providerId, externalId);
  }
}
