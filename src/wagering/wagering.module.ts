import { ReferenceRetryWorker } from './infrastructure/reference-retry.worker.js';
import { MetricsModule } from '../observability/metrics.module.js';
import { ProcessWagerService } from './application/process-wager.service.js';
import { Module } from '@nestjs/common';
import { DatabaseModule } from '../database/database.module.js';
import { WageringController } from './http/wagering.controller.js';
import { wageringProviders } from './wagering.providers.js';

@Module({
  imports: [DatabaseModule, MetricsModule],
  controllers: [WageringController],
  providers: [...wageringProviders, ReferenceRetryWorker],
  exports: [ProcessWagerService],
})
export class WageringModule {}
