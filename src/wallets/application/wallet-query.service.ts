import {
  WalletApplicationError,
  WalletApplicationErrorCode as Code,
} from './wallet-application-error.js';
import { Injectable } from '@nestjs/common';
import { QueryOrder } from '@mikro-orm/core';
import { MikroORM, type EntityManager } from '@mikro-orm/postgresql';
import {
  WalletSchema,
  LedgerSchema,
} from '../../database/persistence/records.js';
import {
  walletFromRecord,
  ledgerFromRecord,
} from '../../database/persistence/domain-mappers.js';
import { classifyDatabaseError } from '../../database/database-error.js';
import { decodeLedgerCursor, encodeLedgerCursor } from './ledger-cursor.js';

@Injectable()
export class WalletQueryService {
  constructor(private readonly orm: MikroORM) {}

  getWallet(walletId: string) {
    return this.read(async (em) => {
      const record = await em.findOne(WalletSchema, walletId);
      if (!record) throw new WalletApplicationError(Code.NotFound, 'query');
      const wallet = walletFromRecord(record);
      return {
        id: wallet.id,
        playerId: wallet.playerId,
        balance: wallet.balance.toJSON(),
        version: wallet.version,
      };
    });
  }

  getLedger(walletId: string, query: { cursor?: string; limit: number }) {
    const afterVersion = query.cursor
      ? decodeLedgerCursor(query.cursor, walletId)
      : undefined;
    return this.read(async (em) => {
      if (!(await em.findOne(WalletSchema, walletId)))
        throw new WalletApplicationError(Code.NotFound, 'query');
      const rows = await em.find(
        LedgerSchema,
        {
          walletId,
          ...(afterVersion === undefined
            ? {}
            : { walletVersion: { $gt: afterVersion } }),
        },
        { orderBy: { walletVersion: QueryOrder.ASC }, limit: query.limit + 1 },
      );
      const page = rows.slice(0, query.limit);
      return {
        walletId,
        items: page.map((row) => {
          const entry = ledgerFromRecord(row);
          return {
            id: entry.id,
            transactionId: entry.transactionId,
            walletVersion: entry.walletVersion,
            direction: entry.direction,
            money: entry.money.toJSON(),
            balanceBefore: entry.balanceBefore.toJSON(),
            balanceAfter: entry.balanceAfter.toJSON(),
            createdAt: entry.createdAt.toISOString(),
          };
        }),
        nextCursor:
          rows.length > query.limit
            ? encodeLedgerCursor(walletId, page[page.length - 1]!.walletVersion)
            : null,
      };
    });
  }

  private async read<T>(work: (em: EntityManager) => Promise<T>): Promise<T> {
    try {
      return await work(this.orm.em.fork());
    } catch (error) {
      if (error instanceof WalletApplicationError) throw error;
      const databaseError = classifyDatabaseError(error);
      if (databaseError.kind === 'transient')
        throw new WalletApplicationError(
          Code.Unavailable,
          'query',
          databaseError.code,
        );
      throw new WalletApplicationError(
        Code.PersistenceFailure,
        'query',
        databaseError.code,
      );
    }
  }
}
