import 'reflect-metadata';
import { ConsoleLogger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module.js';

const app = await NestFactory.create(AppModule, {
  logger: new ConsoleLogger({ json: true }),
});
app.enableShutdownHooks();
await app.listen(app.get(ConfigService).getOrThrow<number>('PORT'), '0.0.0.0');
