import { Module } from '@nestjs/common';
import { SqsModule } from '../infrastructure/sqs.module.js';
import { MetricsModule } from '../observability/metrics.module.js';
import { WageringModule } from '../wagering/wagering.module.js';
import { REQUEST_QUEUE } from './application/request-queue.js';
import { SqsRequestQueue } from './infrastructure/sqs-request-queue.js';
import { WagerMessageHandler } from './infrastructure/wager-message.handler.js';
import { SqsRequestConsumer } from './infrastructure/sqs-request.consumer.js';

@Module({
  imports: [SqsModule, MetricsModule, WageringModule],
  providers: [
    SqsRequestQueue,
    { provide: REQUEST_QUEUE, useExisting: SqsRequestQueue },
    WagerMessageHandler,
    SqsRequestConsumer,
  ],
})
export class MessagingModule {}
