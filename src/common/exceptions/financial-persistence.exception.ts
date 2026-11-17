import { InternalServerErrorException } from '@nestjs/common';

export class FinancialPersistenceException extends InternalServerErrorException {
  constructor(message = 'Financial operation failed') {
    super({ statusCode: 500, code: 'FINANCIAL_PERSISTENCE_FAILURE', message });
  }
}
