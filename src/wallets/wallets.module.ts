import { WalletQueryService } from './application/wallet-query.service.js';
import { Module } from '@nestjs/common';
import { DatabaseModule } from '../database/database.module.js';
import { CreateWalletService } from './application/create-wallet.service.js';
import { WalletsController } from './http/wallets.controller.js';

@Module({
  imports: [DatabaseModule],
  controllers: [WalletsController],
  providers: [CreateWalletService, WalletQueryService],
})
export class WalletsModule {}
