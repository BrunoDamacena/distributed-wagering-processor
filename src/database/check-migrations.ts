import { MikroORM } from '@mikro-orm/postgresql';
import { createOrmOptions } from './orm-options.js';

// Handwritten migrations own constraints/triggers that ORM schema diffs cannot represent.
const orm = await MikroORM.init(
  createOrmOptions(process.env.DATABASE_URL ?? '', 'migration'),
);
try {
  const pending = await orm.migrator.getPending();
  if (pending.length > 0) {
    console.error(
      `${pending.length} unapplied migration(s). Run db:migration:up.`,
    );
    process.exitCode = 1;
  } else {
    console.log(
      'All migrations are applied. Run test:integration to verify financial enforcement.',
    );
  }
} finally {
  await orm.close(true);
}
