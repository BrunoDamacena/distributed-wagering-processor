import { ProcessWagerService } from './application/process-wager.service.js';
import { Module } from '@nestjs/common';
import { DatabaseModule } from '../database/database.module.js';
import { WageringController } from './http/wagering.controller.js';
import { wageringProviders } from './wagering.providers.js';

@Module({
  imports: [DatabaseModule],
  controllers: [WageringController],
  providers: wageringProviders,
  exports: [ProcessWagerService],
})
export class WageringModule {}
