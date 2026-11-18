export function validateEnvironment(env: Record<string, string | undefined>) {
  const consumerEnabled = env.SQS_CONSUMER_ENABLED ?? 'true';
  if (!['true', 'false'].includes(consumerEnabled))
    throw new Error('SQS_CONSUMER_ENABLED must be true or false');
  const publisherEnabled = env.OUTBOX_PUBLISHER_ENABLED ?? 'true';
  if (!['true', 'false'].includes(publisherEnabled))
    throw new Error('OUTBOX_PUBLISHER_ENABLED must be true or false');
  const referenceEnabled = env.REFERENCE_RETRY_ENABLED ?? 'true';
  if (!['true', 'false'].includes(referenceEnabled))
    throw new Error('REFERENCE_RETRY_ENABLED must be true or false');
  const port = String(env.PORT ?? '3000');
  if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535) {
    throw new Error('PORT must be an integer between 1 and 65535');
  }
  const databaseUrl = String(env.DATABASE_URL ?? '');
  try {
    const url = new URL(databaseUrl);
    if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.hostname)
      throw new Error();
  } catch {
    throw new Error('DATABASE_URL must be a PostgreSQL URL');
  }
  if (env.SQS_ENDPOINT) {
    try {
      const url = new URL(String(env.SQS_ENDPOINT));
      if (!['http:', 'https:'].includes(url.protocol)) throw new Error();
    } catch {
      throw new Error('SQS_ENDPOINT must be an HTTP URL');
    }
  }
  const nodeEnv = String(env.NODE_ENV ?? 'development');
  if (!['development', 'test', 'production'].includes(nodeEnv))
    throw new Error('Invalid NODE_ENV');
  if (!/^[A-Za-z0-9._~+/-]+=*$/.test(env.AUTH_TOKEN ?? '')) {
    throw new Error('AUTH_TOKEN must be a nonempty bearer token');
  }
  const defaults = {
    AWS_REGION: 'us-east-1',
    SQS_REQUEST_QUEUE_NAME: 'wager-transactions.fifo',
    SQS_DLQ_NAME: 'wager-transactions-dlq.fifo',
    SQS_EVENT_QUEUE_NAME: 'wager-events.fifo',
  };
  for (const name of [
    'SQS_REQUEST_QUEUE_NAME',
    'SQS_DLQ_NAME',
    'SQS_EVENT_QUEUE_NAME',
  ] as const) {
    if (
      !/^[a-zA-Z0-9_-]{1,75}\.fifo$/.test(String(env[name] ?? defaults[name]))
    ) {
      throw new Error(`${name} must be a FIFO queue name`);
    }
  }
  return {
    ...defaults,
    ...env,
    NODE_ENV: nodeEnv,
    SQS_CONSUMER_ENABLED: consumerEnabled === 'true',
    OUTBOX_PUBLISHER_ENABLED: publisherEnabled === 'true',
    REFERENCE_RETRY_ENABLED: referenceEnabled === 'true',
    PORT: Number(port),
    DATABASE_URL: databaseUrl,
  };
}
