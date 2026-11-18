import { SqsClientService } from './sqs-client.service.js';
import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { GetQueueAttributesCommand } from '@aws-sdk/client-sqs';
import { MikroORM } from '@mikro-orm/postgresql';

@Injectable()
export class DependenciesService {
  private readonly queues: string[];

  constructor(
    config: ConfigService,
    private readonly orm: MikroORM,
    private readonly sqs: SqsClientService,
  ) {
    this.queues = [
      'SQS_REQUEST_QUEUE_NAME',
      'SQS_DLQ_NAME',
      'SQS_EVENT_QUEUE_NAME',
    ].map((name) => config.getOrThrow<string>(name));
  }

  async checkDatabase(): Promise<void> {
    await this.orm.em.getConnection().execute('SELECT 1');
  }

  async checkQueues(): Promise<void> {
    const abortSignal = AbortSignal.timeout(2000);
    await Promise.all(
      this.queues.map(async (QueueName) => {
        const QueueUrl = await this.sqs.queueUrl(QueueName, abortSignal);
        await this.sqs.client.send(
          new GetQueueAttributesCommand({
            QueueUrl,
            AttributeNames: ['QueueArn'],
          }),
          { abortSignal },
        );
      }),
    );
  }
}
