import { WAGER_TELEMETRY } from '../wagering/application/wager-telemetry.js';
import { Module } from '@nestjs/common';
import { MetricsController } from './metrics.controller.js';
import { MetricsService } from './metrics.service.js';

@Module({
  controllers: [MetricsController],
  providers: [
    MetricsService,
    { provide: WAGER_TELEMETRY, useExisting: MetricsService },
  ],
  exports: [MetricsService, WAGER_TELEMETRY],
})
export class MetricsModule {}
