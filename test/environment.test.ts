import { describe, expect, test } from 'bun:test';
import { validateEnvironment } from '../src/config/environment.js';

const valid = { DATABASE_URL: 'postgresql://test:test@localhost:5432/test' };

describe('environment validation', () => {
  test('applies local defaults', () => {
    expect(validateEnvironment(valid)).toMatchObject({
      PORT: 3000,
      AWS_REGION: 'us-east-1',
    });
  });
  for (const PORT of ['0', '65536', '3.5', '', 'abc']) {
    test(`rejects invalid port ${PORT}`, () => {
      expect(() => validateEnvironment({ ...valid, PORT })).toThrow('PORT');
    });
  }
  test('rejects missing database configuration', () => {
    expect(() => validateEnvironment({})).toThrow('DATABASE_URL');
  });
  test('does not expose malformed configuration values', () => {
    expect(() =>
      validateEnvironment({ DATABASE_URL: 'secret-password' }),
    ).toThrow('DATABASE_URL must be a PostgreSQL URL');
  });
  test('rejects malformed endpoints and non-FIFO queue names', () => {
    expect(() =>
      validateEnvironment({ ...valid, SQS_ENDPOINT: 'file:///tmp' }),
    ).toThrow('SQS_ENDPOINT');
    expect(() =>
      validateEnvironment({ ...valid, SQS_REQUEST_QUEUE_NAME: 'standard' }),
    ).toThrow('FIFO');
  });
});
