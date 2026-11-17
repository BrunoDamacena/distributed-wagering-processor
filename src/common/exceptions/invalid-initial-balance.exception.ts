import { BadRequestException } from '@nestjs/common';

export class InvalidInitialBalanceException extends BadRequestException {
  constructor(code = 'INVALID_INITIAL_BALANCE') {
    super({ statusCode: 400, code, message: 'Invalid initial balance' });
  }
}
