import { Injectable, Logger } from '@nestjs/common';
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
import { WalletNotFoundException } from '../../common/exceptions/wallet-not-found.exception.js';
import { InfrastructureUnavailableException } from '../../common/exceptions/infrastructure-unavailable.exception.js';
import { FinancialPersistenceException } from '../../common/exceptions/financial-persistence.exception.js';
import { decodeLedgerCursor, encodeLedgerCursor } from './ledger-cursor.js';

@Injectable()
export class WalletQueryService {
  private readonly logger = new Logger(WalletQueryService.name);
  constructor(private readonly orm: MikroORM) {}

  getWallet(walletId: string, correlationId: string) {
    return this.read(walletId, correlationId, async (em) => {
      const record = await em.findOne(WalletSchema, walletId);
      if (!record) throw new WalletNotFoundException();
      const wallet = walletFromRecord(record);
      return {
        id: wallet.id,
        playerId: wallet.playerId,
        balance: wallet.balance.toJSON(),
        version: wallet.version,
      };
    });
  }

  getLedger(
    walletId: string,
    query: { cursor?: string; limit: number },
    correlationId: string,
  ) {
    const afterVersion = query.cursor
      ? decodeLedgerCursor(query.cursor, walletId)
      : undefined;
    return this.read(walletId, correlationId, async (em) => {
      if (!(await em.findOne(WalletSchema, walletId)))
        throw new WalletNotFoundException();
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

  private async read<T>(
    walletId: string,
    correlationId: string,
    work: (em: EntityManager) => Promise<T>,
  ): Promise<T> {
    try {
      return await work(this.orm.em.fork());
    } catch (error) {
      if (error instanceof WalletNotFoundException) throw error;
      const databaseError = classifyDatabaseError(error);
      this.logger.error({
        event: 'wallet.query.failed',
        correlationId,
        walletId,
        errorCode: databaseError.code ?? 'UNKNOWN',
      });
      if (databaseError.kind === 'transient')
        throw new InfrastructureUnavailableException(
          'Wallet queries are temporarily unavailable',
        );
      throw new FinancialPersistenceException('Wallet query failed');
    }
  }
}
