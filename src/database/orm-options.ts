import { defineConfig } from '@mikro-orm/postgresql';
import { Migrator } from '@mikro-orm/migrations';
import { resolve } from 'node:path';

export function createOrmOptions(
  databaseUrl: string,
  purpose: 'application' | 'migration' = 'application',
) {
  try {
    const url = new URL(databaseUrl);
    if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.hostname)
      throw new Error();
  } catch {
    throw new Error('DATABASE_URL must be a PostgreSQL URL');
  }
  return defineConfig({
    clientUrl: databaseUrl,
    // Register persistence schemas explicitly here when financial models are added.
    entities: [],
    discovery: { warnWhenNoEntities: false },
    ensureDatabase: false,
    allowGlobalContext: false,
    debug: false,
    preferTs: false,
    pool: { min: 0, max: 5, idleTimeoutMillis: 10000 },
    driverOptions: {
      connectionTimeoutMillis: 1500,
      query_timeout: purpose === 'migration' ? 30000 : 1500,
      statement_timeout: purpose === 'migration' ? 30000 : 1500,
    },
    extensions: [Migrator],
    migrations: {
      path: resolve(import.meta.dirname, 'migrations'),
      pathTs: resolve(process.cwd(), 'src/database/migrations'),
      glob: 'Migration*.js',
      emit: 'ts',
      transactional: true,
      allOrNothing: true,
      disableForeignKeys: false,
      snapshotOnMigrate: false,
    },
  });
}
