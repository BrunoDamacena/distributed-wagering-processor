import { MetricsModule } from '../observability/metrics.module.js';
import { WalletReconciliationController } from './http/wallet-reconciliation.controller.js';
import { reconciliationProviders } from './reconciliation.providers.js';
import { WalletQueryService } from './application/wallet-query.service.js';
import { Module } from '@nestjs/common';
import { DatabaseModule } from '../database/database.module.js';
import { CreateWalletService } from './application/create-wallet.service.js';
import { WalletsController } from './http/wallets.controller.js';

@Module({
  imports: [DatabaseModule, MetricsModule],
  controllers: [WalletsController, WalletReconciliationController],
  providers: [
    CreateWalletService,
    WalletQueryService,
    ...reconciliationProviders,
  ],
})
export class WalletsModule {}
