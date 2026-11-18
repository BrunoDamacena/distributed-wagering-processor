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
import type { z } from 'zod';
import {
  normalizedUuidSchema as uuid,
  identifierSchema as externalIdentifier,
} from '../../common/validation/request-primitives.schema.js';
import { ProcessWagerService } from '../application/process-wager.service.js';
import { WagerQueryService } from '../application/wager-query.service.js';
import { wagerBodySchema } from '../application/wager-command.js';
import { WagerTransactionStatus as Status } from '../domain/wager-types.js';
import { WagerHttpExceptionFilter } from './wager-http-exception.filter.js';
import { correlationId } from '../../common/http/correlation-id.js';

const httpStatusByTransactionStatus = {
  [Status.Pending]: HttpStatus.ACCEPTED,
  [Status.PendingReference]: HttpStatus.ACCEPTED,
  [Status.Processed]: HttpStatus.OK,
  [Status.Rejected]: HttpStatus.UNPROCESSABLE_ENTITY,
  [Status.Failed]: HttpStatus.INTERNAL_SERVER_ERROR,
} satisfies Record<Status, HttpStatus>;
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
    @Body({ schema: wagerBodySchema }) body: z.infer<typeof wagerBodySchema>,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Res({ passthrough: true }) response: Response,
  ) {
    const context = { correlationId: correlationId(response) };
    const result = await this.processor.execute(
      { ...body, idempotencyKey },
      context,
    );
    response.status(httpStatusByTransactionStatus[result.status]);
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
