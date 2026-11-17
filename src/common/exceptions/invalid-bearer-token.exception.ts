import { UnauthorizedException } from '@nestjs/common';

export class InvalidBearerTokenException extends UnauthorizedException {
  constructor() {
    super('Invalid or missing bearer token');
  }
}
