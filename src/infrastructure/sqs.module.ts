import { Module } from '@nestjs/common';
import { SqsClientService } from './sqs-client.service.js';

@Module({ providers: [SqsClientService], exports: [SqsClientService] })
export class SqsModule {}
