import { InvalidBearerTokenException } from '../common/exceptions/invalid-bearer-token.exception.js';
import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import { createHash, timingSafeEqual } from 'node:crypto';
import type { Request, Response } from 'express';
import { IS_PUBLIC } from './public.decorator.js';

@Injectable()
export class BearerTokenGuard implements CanActivate {
  private readonly expectedHash: Buffer;

  constructor(
    private readonly reflector: Reflector,
    config: ConfigService,
  ) {
    const token = config.getOrThrow<string>('AUTH_TOKEN');
    if (!/^[A-Za-z0-9._~+/-]+=*$/.test(token)) {
      throw new Error('AUTH_TOKEN must be a nonempty bearer token');
    }
    this.expectedHash = this.hash(token);
  }

  canActivate(context: ExecutionContext): boolean {
    if (
      this.reflector.getAllAndOverride<boolean>(IS_PUBLIC, [
        context.getHandler(),
        context.getClass(),
      ])
    ) {
      return true;
    }
    const request = context.switchToHttp().getRequest<Request>();
    const authorization = request.headers.authorization;
    const match =
      typeof authorization === 'string'
        ? /^Bearer ([A-Za-z0-9._~+/-]+=*)$/i.exec(authorization)
        : null;
    if (!match || !timingSafeEqual(this.expectedHash, this.hash(match[1]!))) {
      context
        .switchToHttp()
        .getResponse<Response>()
        .setHeader('WWW-Authenticate', 'Bearer');
      throw new InvalidBearerTokenException();
    }
    return true;
  }

  private hash(token: string): Buffer {
    return createHash('sha256').update(token).digest();
  }
}
