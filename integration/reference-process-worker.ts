import 'reflect-metadata';
import { MikroORM } from '@mikro-orm/postgresql';
import { createOrmOptions } from '../src/database/orm-options.js';
import { MikroOrmWagerStore } from '../src/wagering/infrastructure/mikro-orm-wager.store.js';
import { RetryReferenceService } from '../src/wagering/application/retry-reference.service.js';

const orm = await MikroORM.init({
  ...createOrmOptions(process.env.DATABASE_URL ?? ''),
  schema: process.env.TEST_DB_SCHEMA,
  logger: () => undefined,
});
try {
  const store = new MikroOrmWagerStore(orm);
  const mode = process.env.TEST_REFERENCE_MODE;
  const retry = new RetryReferenceService(
    mode === 'before-commit'
      ? {
          withDueReference: (work) =>
            store.withDueReference(async (pending) => {
              const result = await work(pending);
              console.log(
                JSON.stringify({ transactionId: pending.transaction.id }),
              );
              await new Promise<void>(() => {
                setInterval(() => undefined, 1000);
              });
              return result;
            }),
        }
      : store,
  );
  if (mode === 'drain') {
    while (await retry.execute()) {
      /* Consume all currently due work. */
    }
  } else {
    const result = await retry.execute();
    console.log(JSON.stringify({ transactionId: result?.transactionId }));
    await new Promise<void>(() => {
      setInterval(() => undefined, 1000);
    });
  }
} finally {
  await orm.close(true);
}
