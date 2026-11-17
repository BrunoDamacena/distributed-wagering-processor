import 'reflect-metadata';
import { MikroORM } from '@mikro-orm/postgresql';
import { createOrmOptions } from '../src/database/orm-options.js';
import { MikroOrmWagerStore } from '../src/wagering/infrastructure/mikro-orm-wager.store.js';
import { ProcessWagerService } from '../src/wagering/application/process-wager.service.js';
import { WagerApplicationError } from '../src/wagering/application/wager-application-error.js';

const orm = await MikroORM.init({
  ...createOrmOptions(process.env.DATABASE_URL ?? ''),
  schema: process.env.TEST_DB_SCHEMA,
  logger: () => undefined,
});
try {
  const processor = new ProcessWagerService(new MikroOrmWagerStore(orm));
  const result = await processor.execute(JSON.parse(await Bun.stdin.text()), {
    correlationId: 'three-process-test',
  });
  console.log(JSON.stringify(result));
} catch (error) {
  console.log(
    JSON.stringify({
      error:
        error instanceof WagerApplicationError ? error.code : 'WORKER_FAILED',
    }),
  );
  process.exitCode = 1;
} finally {
  await orm.close(true);
}
