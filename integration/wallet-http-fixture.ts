import { MetricsModule } from '../src/observability/metrics.module.js';
import { WalletReconciliationController } from '../src/wallets/http/wallet-reconciliation.controller.js';
import { reconciliationProviders } from '../src/wallets/reconciliation.providers.js';
import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { MikroORM } from '@mikro-orm/postgresql';
import { WalletQueryService } from '../src/wallets/application/wallet-query.service.js';
import { Test } from '@nestjs/testing';
import { ConfigModule } from '@nestjs/config';
import { AuthModule } from '../src/auth/auth.module.js';
import { WalletsController } from '../src/wallets/http/wallets.controller.js';
import { CreateWalletService } from '../src/wallets/application/create-wallet.service.js';
import { RequestLoggingMiddleware } from '../src/observability/request-logging.middleware.js';

export async function httpApplication(
  orm: MikroORM,
): Promise<INestApplication> {
  const module = await Test.createTestingModule({
    imports: [
      ConfigModule.forRoot({
        isGlobal: true,
        ignoreEnvFile: true,
        load: [() => ({ AUTH_TOKEN: 'test-token' })],
      }),
      AuthModule,
      MetricsModule,
    ],
    controllers: [WalletsController, WalletReconciliationController],
    providers: [
      ...reconciliationProviders,
      CreateWalletService,
      WalletQueryService,
      { provide: MikroORM, useValue: orm },
    ],
  }).compile();
  const app = module.createNestApplication({ logger: false });
  const logging = new RequestLoggingMiddleware();
  app.use(logging.use.bind(logging));
  await app.init();
  return app;
}
