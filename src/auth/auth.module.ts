import { APP_GUARD } from '@nestjs/core';
import { BearerTokenGuard } from './bearer-token.guard.js';
import { AuthController } from './auth.controller.js';
import { Injectable, Module } from '@nestjs/common';

export const PROVIDER_IDENTITY = Symbol('PROVIDER_IDENTITY');
export interface ProviderIdentityPort {
  verifyBearerToken(token: string): Promise<{ providerId: string } | null>;
}

@Injectable()
export class DeferredProviderIdentity implements ProviderIdentityPort {
  verifyBearerToken(_token: string): Promise<null> {
    return Promise.resolve(null);
  }
}

@Module({
  controllers: [AuthController],
  providers: [
    { provide: APP_GUARD, useClass: BearerTokenGuard },
    { provide: PROVIDER_IDENTITY, useClass: DeferredProviderIdentity },
  ],
  exports: [PROVIDER_IDENTITY],
})
export class AuthModule {}
