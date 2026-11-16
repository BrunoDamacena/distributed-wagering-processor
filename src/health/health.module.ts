import { Module } from '@nestjs/common';
import { TerminusModule } from '@nestjs/terminus';
import { InfrastructureModule } from '../infrastructure/infrastructure.module.js';
import { HealthController } from './health.controller.js';

@Module({
  imports: [
    InfrastructureModule,
    TerminusModule.forRoot({ gracefulShutdownTimeoutMs: 0 }),
  ],
  controllers: [HealthController],
})
export class HealthModule {}
