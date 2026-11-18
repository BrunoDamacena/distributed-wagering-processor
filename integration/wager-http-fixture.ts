import { MetricsModule } from '../src/observability/metrics.module.js';
import 'reflect-metadata';
import { Test } from '@nestjs/testing';
import { ConfigModule } from '@nestjs/config';
import { MikroORM } from '@mikro-orm/postgresql';
import { AuthModule } from '../src/auth/auth.module.js';
import { WageringController } from '../src/wagering/http/wagering.controller.js';
import { wageringProviders } from '../src/wagering/wagering.providers.js';
import { RequestLoggingMiddleware } from '../src/observability/request-logging.middleware.js';

export async function wagerHttpApplication(orm: MikroORM) {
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
    controllers: [WageringController],
    providers: [...wageringProviders, { provide: MikroORM, useValue: orm }],
  }).compile();
  const app = module.createNestApplication({ logger: false });
  const logging = new RequestLoggingMiddleware();
  app.use(logging.use.bind(logging));
  await app.init();
  return app;
}
