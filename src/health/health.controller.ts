import { Public } from '../auth/public.decorator.js';
import { Controller, Get } from '@nestjs/common';
import {
  HealthCheck,
  HealthCheckService,
  HealthIndicatorService,
} from '@nestjs/terminus';
import { DependenciesService } from '../infrastructure/dependencies.service.js';

@Public()
@Controller('health')
export class HealthController {
  constructor(
    private readonly health: HealthCheckService,
    private readonly indicators: HealthIndicatorService,
    private readonly dependencies: DependenciesService,
  ) {}

  @Get('live')
  live() {
    return { status: 'ok' };
  }

  @Get('ready')
  @HealthCheck()
  ready() {
    return this.health.check([
      () => this.check('postgres', () => this.dependencies.checkDatabase()),
      () => this.check('sqs', () => this.dependencies.checkQueues()),
    ]);
  }

  private async check(name: string, probe: () => Promise<void>) {
    const indicator = this.indicators.check(name);
    try {
      await probe();
      return indicator.up();
    } catch {
      return indicator.down();
    }
  }
}
