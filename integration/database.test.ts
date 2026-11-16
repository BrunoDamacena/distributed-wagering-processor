import { rejects } from 'node:assert/strict';
import { expect, test } from 'bun:test';
import { MikroORM } from '@mikro-orm/postgresql';
import { Migration } from '@mikro-orm/migrations';
import { randomUUID } from 'node:crypto';
import { createOrmOptions } from '../src/database/orm-options.js';

// No financial tables or data are touched. Each run owns a disposable schema.
class Migration20990101000000 extends Migration {
  override async up(): Promise<void> {
    this.addSql('create table setup_probe (id integer primary key)');
  }
  override async down(): Promise<void> {
    this.addSql('drop table setup_probe');
  }
}

test('PostgreSQL connectivity, migration tracking, up/down and transaction rollback', async () => {
  const schema = `setup_test_${randomUUID().replaceAll('-', '')}`;
  const options = createOrmOptions(process.env.DATABASE_URL ?? '', 'migration');
  const orm = await MikroORM.init({
    ...options,
    schema,
    logger: () => undefined,
    migrations: {
      ...options.migrations,
      schema,
      snapshot: false,
      migrationsList: [Migration20990101000000],
    },
  });
  const connection = orm.em.getConnection();
  try {
    expect(await connection.execute('SELECT 1 AS connected')).toEqual([
      { connected: 1 },
    ]);
    await connection.execute(`create schema "${schema}"`);
    const migrator = orm.migrator;
    await migrator.up();
    expect(await migrator.getExecuted()).toHaveLength(1);
    expect(await migrator.getPending()).toHaveLength(0);
    await rejects(
      () =>
        orm.em.fork().transactional(async (em) => {
          await em
            .getConnection()
            .execute(
              `insert into "${schema}".setup_probe (id) values (1)`,
              [],
              'run',
              em.getTransactionContext(),
            );
          throw new Error('force rollback');
        }),
      /force rollback/,
    );
    expect(
      await connection.execute(`select * from "${schema}".setup_probe`),
    ).toEqual([]);
    await migrator.down();
    expect(await migrator.getExecuted()).toHaveLength(0);
    const rows = await connection.execute<{ table_name: string | null }[]>(
      'select to_regclass(?)::text as table_name',
      [`${schema}.setup_probe`],
    );
    expect(rows[0]?.table_name).toBeNull();
  } finally {
    try {
      await connection.execute(`drop schema if exists "${schema}" cascade`);
    } finally {
      await orm.close(true);
    }
  }
}, 15000);
