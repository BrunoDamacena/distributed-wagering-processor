import { expect, test } from 'bun:test';
import {
  initialReferenceSchedule,
  advanceReferenceSchedule,
  REFERENCE_TTL_MS,
} from '../src/wagering/application/reference-retry-policy.js';
import { validateEnvironment } from '../src/config/environment.js';

test('reference retries advance exponentially, cap at one minute and preserve the initial TTL', () => {
  const now = new Date('2026-11-18T00:00:00Z');
  let schedule = initialReferenceSchedule(now);
  expect(schedule.attempts).toBe(0);
  expect(schedule.nextAttemptAt!.getTime() - now.getTime()).toBe(1000);
  expect(schedule.expiresAt.getTime() - now.getTime()).toBe(REFERENCE_TTL_MS);
  const expiry = schedule.expiresAt.getTime();
  for (const delay of [2000, 4000, 8000, 16000, 32000, 60000, 60000]) {
    schedule = advanceReferenceSchedule(schedule, now);
    expect(schedule.nextAttemptAt!.getTime() - now.getTime()).toBe(delay);
    expect(schedule.expiresAt.getTime()).toBe(expiry);
  }
  const nearExpiry = new Date(expiry - 500);
  expect(
    advanceReferenceSchedule(schedule, nearExpiry).nextAttemptAt!.getTime(),
  ).toBe(expiry);
});
test('reference worker flag defaults on and rejects ambiguous configuration', () => {
  const env = {
    AUTH_TOKEN: 'test',
    DATABASE_URL: 'postgresql://test:test@localhost/db',
  };
  expect(validateEnvironment(env).REFERENCE_RETRY_ENABLED).toBe(true);
  expect(
    validateEnvironment({ ...env, REFERENCE_RETRY_ENABLED: 'false' })
      .REFERENCE_RETRY_ENABLED,
  ).toBe(false);
  expect(() =>
    validateEnvironment({ ...env, REFERENCE_RETRY_ENABLED: 'yes' }),
  ).toThrow('REFERENCE_RETRY_ENABLED');
});
