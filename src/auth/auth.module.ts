import { CanActivate, Injectable, Module } from '@nestjs/common';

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

// Explicit extension point for future financial controllers. Does not authenticate.
// Replace with external IdP verification before exposing financial endpoints.
@Injectable()
export class NoopProviderAuthGuard implements CanActivate {
  canActivate(): boolean {
    return true;
  }
}

@Module({
  providers: [
    NoopProviderAuthGuard,
    { provide: PROVIDER_IDENTITY, useClass: DeferredProviderIdentity },
  ],
  exports: [NoopProviderAuthGuard, PROVIDER_IDENTITY],
})
export class AuthModule {}
