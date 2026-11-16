import { Injectable, OnApplicationShutdown } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  SQSClient,
  GetQueueUrlCommand,
  GetQueueAttributesCommand,
} from '@aws-sdk/client-sqs';
import { Pool } from 'pg';

@Injectable()
export class DependenciesService implements OnApplicationShutdown {
  private readonly database: Pool;
  private readonly sqs: SQSClient;
  private readonly queues: string[];

  constructor(config: ConfigService) {
    this.database = new Pool({
      connectionString: config.getOrThrow<string>('DATABASE_URL'),
      max: 5,
      connectionTimeoutMillis: 1500,
      query_timeout: 1500,
      statement_timeout: 1500,
      idleTimeoutMillis: 10000,
    });
    // Idle connection errors must not terminate an otherwise live HTTP process.
    this.database.on('error', () => undefined);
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
    await this.database.query('SELECT 1');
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

  async onApplicationShutdown(): Promise<void> {
    this.sqs.destroy();
    await this.database.end();
  }
}
