import { Injectable } from '@nestjs/common';
import { MikroORM } from '@mikro-orm/postgresql';
import { classifyDatabaseError } from '../../database/database-error.js';
import { LedgerDirection } from '../../wagering/domain/wager-types.js';
import type {
  ReconciliationReader,
  ReconciliationSnapshot,
} from '../application/reconciliation-reader.js';
import {
  WalletApplicationError,
  WalletApplicationErrorCode,
} from '../application/wallet-application-error.js';

type SnapshotRow = Omit<ReconciliationSnapshot, 'checkedAt'> & {
  checkedAt: Date | string;
};

@Injectable()
export class MikroOrmReconciliationReader implements ReconciliationReader {
  constructor(private readonly orm: MikroORM) {}

  async read(walletId: string): Promise<ReconciliationSnapshot | undefined> {
    try {
      const em = this.orm.em.fork();
      const schema = em
        .getPlatform()
        .quoteIdentifier(this.orm.config.get('schema')!);
      // One SELECT sees one MVCC snapshot, without wallet locks or a long-lived transaction.
      // Unconstrained numeric arithmetic deliberately reports even corrupted, out-of-range totals.
      const [row] = await em.getConnection().execute<SnapshotRow[]>(
        `
        select w.id as "walletId", w.currency, w.version as "walletVersion",
          round(w.balance, 2)::text as "storedBalance",
          round(l.balance, 2)::text as "calculatedBalance",
          round(w.balance - l.balance, 2)::text as difference,
          l.entries::text as "checkedEntries", w.balance = l.balance as consistent,
          statement_timestamp() as "checkedAt"
        from ${schema}.wallets w
        cross join lateral (
          select coalesce(sum(case direction when ? then amount else -amount end), 0) as balance,
            count(*) as entries
          from ${schema}.wallet_ledger_entries where wallet_id = w.id
        ) l
        where w.id = ?
      `,
        [LedgerDirection.Credit, walletId],
      );
      return row ? { ...row, checkedAt: new Date(row.checkedAt) } : undefined;
    } catch (error) {
      const classification = classifyDatabaseError(error);
      throw new WalletApplicationError(
        classification.kind === 'transient'
          ? WalletApplicationErrorCode.Unavailable
          : WalletApplicationErrorCode.PersistenceFailure,
        'reconciliation',
        classification.code,
      );
    }
  }
}
