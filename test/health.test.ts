import { ConfigModule } from '@nestjs/config';
import { AuthModule } from '../src/auth/auth.module.js';
import 'reflect-metadata';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { HealthModule } from '../src/health/health.module.js';
import { DependenciesService } from '../src/infrastructure/dependencies.service.js';
import { RequestLoggingMiddleware } from '../src/observability/request-logging.middleware.js';

describe('health HTTP contract', () => {
  let app: INestApplication;
  let databaseDown: boolean;
  let queuesDown: boolean;
  let probeCount: number;

  beforeEach(async () => {
    databaseDown = false;
    queuesDown = false;
    probeCount = 0;
    const module = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          ignoreEnvFile: true,
          load: [
            () => ({
              AUTH_TOKEN: 'test-token',
              DATABASE_URL: 'postgresql://test:test@127.0.0.1:1/test',
            }),
          ],
        }),
        AuthModule,
        HealthModule,
      ],
    })
      .overrideProvider(DependenciesService)
      .useValue({
        checkDatabase: () => {
          probeCount++;
          return databaseDown
            ? Promise.reject(new Error('private-db-secret'))
            : Promise.resolve();
        },
        checkQueues: () => {
          probeCount++;
          return queuesDown
            ? Promise.reject(new Error('private-aws-secret'))
            : Promise.resolve();
        },
      })
      .compile();
    app = module.createNestApplication({ logger: false });
    const logging = new RequestLoggingMiddleware();
    app.use(logging.use.bind(logging));
    await app.init();
  });

  afterEach(async () => {
    await app.close();
  });

  test('liveness is public and never probes dependencies', async () => {
    databaseDown = queuesDown = true;
    await request(app.getHttpServer())
      .get('/health/live')
      .expect(200, { status: 'ok' });
    expect(probeCount).toBe(0);
  });

  test('readiness reports both dependencies up', async () => {
    const response = await request(app.getHttpServer())
      .get('/health/ready')
      .expect(200);
    expect(response.body.details).toEqual({
      postgres: { status: 'up' },
      sqs: { status: 'up' },
    });
    expect(probeCount).toBe(2);
  });

  for (const dependency of ['postgres', 'sqs']) {
    test(`readiness returns 503 when ${dependency} fails without leaking errors`, async () => {
      databaseDown = dependency === 'postgres';
      queuesDown = dependency === 'sqs';
      const response = await request(app.getHttpServer())
        .get('/health/ready')
        .expect(503);
      expect(response.body.details[dependency].status).toBe('down');
      expect(JSON.stringify(response.body)).not.toContain('secret');
      databaseDown = queuesDown = false;
      await request(app.getHttpServer()).get('/health/ready').expect(200);
    });
  }

  test('protects routes by default and accepts the configured bearer token', async () => {
    await request(app.getHttpServer()).get('/auth/check').expect(401);
    for (const authorization of [
      'Bearer wrong',
      'Basic test-token',
      'Bearer test-token extra',
    ]) {
      const denied = await request(app.getHttpServer())
        .get('/auth/check')
        .set('Authorization', authorization)
        .expect(401);
      expect(denied.headers['www-authenticate']).toBe('Bearer');
    }
    await request(app.getHttpServer())
      .get('/auth/check')
      .set('Authorization', 'Bearer test-token')
      .expect(200, { authenticated: true });
    await request(app.getHttpServer())
      .get('/health/live')
      .set('Authorization', 'Bearer wrong')
      .expect(200);
  });

  test('returns a safe supplied correlation ID and replaces invalid values', async () => {
    const supplied = await request(app.getHttpServer())
      .get('/health/live')
      .set('X-Correlation-Id', 'test-123');
    expect(supplied.headers['x-correlation-id']).toBe('test-123');
    const generated = await request(app.getHttpServer())
      .get('/health/live')
      .set('X-Correlation-Id', 'invalid value');
    expect(generated.headers['x-correlation-id']).toMatch(/^[a-f0-9-]{36}$/);
  });
});
