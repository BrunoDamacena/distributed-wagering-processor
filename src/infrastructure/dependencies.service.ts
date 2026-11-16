import { Injectable, OnApplicationShutdown } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  SQSClient,
  GetQueueUrlCommand,
  GetQueueAttributesCommand,
} from '@aws-sdk/client-sqs';
import { MikroORM } from '@mikro-orm/postgresql';

@Injectable()
export class DependenciesService implements OnApplicationShutdown {
  private readonly sqs: SQSClient;
  private readonly queues: string[];

  constructor(
    config: ConfigService,
    private readonly orm: MikroORM,
  ) {
    this.sqs = new SQSClient({
      region: config.getOrThrow<string>('AWS_REGION'),
      endpoint: config.get<string>('SQS_ENDPOINT'),
      maxAttempts: 1,
    });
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
        const { QueueUrl } = await this.sqs.send(
          new GetQueueUrlCommand({ QueueName }),
          { abortSignal },
        );
        if (!QueueUrl) throw new Error('Queue unavailable');
        await this.sqs.send(
          new GetQueueAttributesCommand({
            QueueUrl,
            AttributeNames: ['QueueArn'],
          }),
          { abortSignal },
        );
      }),
    );
  }

  onApplicationShutdown(): void {
    this.sqs.destroy();
  }
}
