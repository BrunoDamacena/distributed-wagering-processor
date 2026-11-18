import { Injectable, type OnApplicationShutdown } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { GetQueueUrlCommand, SQSClient } from '@aws-sdk/client-sqs';

@Injectable()
export class SqsClientService implements OnApplicationShutdown {
  readonly client: SQSClient;
  constructor(config: ConfigService) {
    this.client = new SQSClient({
      region: config.get<string>('AWS_REGION') ?? 'us-east-1',
      endpoint: config.get<string>('SQS_ENDPOINT'),
      maxAttempts: 1,
    });
  }
  async queueUrl(name: string, signal: AbortSignal): Promise<string> {
    const { QueueUrl } = await this.client.send(
      new GetQueueUrlCommand({ QueueName: name }),
      { abortSignal: signal },
    );
    if (!QueueUrl) throw new Error('Queue unavailable');
    return QueueUrl;
  }
  onApplicationShutdown(): void {
    this.client.destroy();
  }
}
