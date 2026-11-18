import { SqsModule } from './sqs.module.js';
import { DatabaseModule } from '../database/database.module.js';
import { Module } from '@nestjs/common';
import { DependenciesService } from './dependencies.service.js';

@Module({
  imports: [DatabaseModule, SqsModule],
  providers: [DependenciesService],
  exports: [DependenciesService],
})
export class InfrastructureModule {}
