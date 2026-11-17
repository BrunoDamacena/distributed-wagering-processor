import { BadRequestException } from '@nestjs/common';

export class InvalidLedgerCursorException extends BadRequestException {
  constructor() {
    super({
      statusCode: 400,
      code: 'INVALID_LEDGER_CURSOR',
      message: 'Invalid ledger cursor for this wallet',
    });
  }
}
