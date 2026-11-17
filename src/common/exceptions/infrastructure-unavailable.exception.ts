import { ServiceUnavailableException } from '@nestjs/common';

export class InfrastructureUnavailableException extends ServiceUnavailableException {
  constructor(message = 'Service is temporarily unavailable') {
    super({ statusCode: 503, code: 'INFRASTRUCTURE_UNAVAILABLE', message });
  }
}
