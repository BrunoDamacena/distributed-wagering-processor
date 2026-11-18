import {
  MetricsService,
  CounterName,
} from '../../observability/metrics.service.js';
import { InvalidInitialBalanceException } from '../../common/exceptions/invalid-initial-balance.exception.js';
import { WalletAlreadyExistsException } from '../../common/exceptions/wallet-already-exists.exception.js';
import { InfrastructureUnavailableException } from '../../common/exceptions/infrastructure-unavailable.exception.js';
import { FinancialPersistenceException } from '../../common/exceptions/financial-persistence.exception.js';
import type { IntegrationEvent } from '../../shared/events/integration-event.js';
import { Injectable, Logger } from '@nestjs/common';
import { classifyDatabaseError } from '../../database/database-error.js';
import { MikroORM } from '@mikro-orm/postgresql';
import { randomUUID } from 'node:crypto';
import { Wallet } from '../domain/wallet.js';
import { Money, type MoneyProps } from '../../shared/domain/money.js';
import { DomainError } from '../../shared/domain/domain-error.js';
import { WagerTransaction } from '../../wagering/domain/wager-transaction.js';
import { WalletLedgerEntry } from '../domain/wallet-ledger-entry.js';
import { LedgerDirection } from '../../wagering/domain/wager-types.js';
import {
  WalletSchema,
  WagerSchema,
  LedgerSchema,
  OutboxSchema,
} from '../../database/persistence/records.js';
import {
  walletToRecord,
  wagerToRecord,
  ledgerToRecord,
} from '../../database/persistence/domain-mappers.js';
import { eventToOutbox } from '../../database/persistence/outbox-mapper.js';
import { WalletBalanceChanged } from '../domain/events/wallet-balance-changed.js';
import { WagerTransactionProcessed } from '../../wagering/domain/events/wager-transaction-processed.js';
import { hashCanonicalPayload } from '../../shared/domain/canonical-payload.js';

@Injectable()
export class CreateWalletService {
  private readonly logger = new Logger(CreateWalletService.name);
  constructor(
    private readonly orm: MikroORM,
    private readonly metrics: MetricsService,
  ) {}

  async execute(
    input: { playerId: string; initialBalance: MoneyProps },
    correlationId: string,
  ) {
    let initialBalance: Money;
    try {
      initialBalance = Money.from(input.initialBalance);
    } catch (error) {
      if (error instanceof DomainError)
        throw new InvalidInitialBalanceException(error.code);
      throw error;
    }
    const at = new Date();
    const wallet = Wallet.open({
      id: randomUUID(),
      playerId: input.playerId,
      initialBalance,
      at,
    });
    try {
      await this.orm.em.fork().transactional(async (em) => {
        await em.insert(WalletSchema, walletToRecord(wallet));
        if (!initialBalance.isPositive()) return;
        const transaction = WagerTransaction.opening({
          id: randomUUID(),
          walletId: wallet.id,
          playerId: wallet.playerId,
          money: initialBalance,
          createdAt: at,
          payloadHash: hashCanonicalPayload({
            providerId: '__internal__',
            externalTransactionId: `opening:${wallet.id}`,
            walletId: wallet.id,
            playerId: wallet.playerId,
            kind: 'OPENING',
            money: { ...initialBalance.toJSON() },
          }),
        });
        transaction.markProcessed(
          undefined,
          { balance: initialBalance, walletVersion: 1 },
          at,
        );
        const entry = WalletLedgerEntry.create({
          id: randomUUID(),
          walletId: wallet.id,
          transactionId: transaction.id,
          walletVersion: 1,
          direction: LedgerDirection.Credit,
          money: initialBalance,
          balanceBefore: Money.zero(wallet.currency),
          balanceAfter: initialBalance,
          createdAt: at,
        });
        await em.insert(
          WagerSchema,
          wagerToRecord(transaction, {
            correlationId,
            updatedAt: at,
            referenceAttempts: 0,
            nextReferenceAttemptAt: null,
            referenceExpiresAt: null,
          }),
        );
        await em.insert(LedgerSchema, ledgerToRecord(entry));
        const events: IntegrationEvent<object>[] = [
          WagerTransactionProcessed.from(transaction, {
            eventId: randomUUID(),
            correlationId,
            occurredAt: at,
          }),
          WalletBalanceChanged.from(wallet, entry, {
            eventId: randomUUID(),
            correlationId,
            occurredAt: at,
          }),
        ];
        for (const event of events)
          await em.insert(OutboxSchema, eventToOutbox(event, transaction.id));
      });
    } catch (error) {
      const databaseError = classifyDatabaseError(error);
      if (
        databaseError.kind === 'unique' &&
        databaseError.constraint === 'uq_wallet_owner'
      ) {
        throw new WalletAlreadyExistsException();
      }
      const transient = databaseError.kind === 'transient';
      // Never hand SQL exception text/parameters to the HTTP error logger.
      this.logger.error({
        event: 'wallet.creation.failed',
        correlationId,
        walletId: wallet.id,
        transient,
        errorCode: databaseError.code ?? 'UNKNOWN',
      });
      if (transient)
        throw new InfrastructureUnavailableException(
          'Wallet creation is temporarily unavailable',
        );
      throw new FinancialPersistenceException('Wallet creation failed');
    }
    if (initialBalance.isPositive()) {
      try {
        this.metrics.increment(CounterName.WalletOpeningProcessed);
      } catch {
        /* A metric failure cannot turn a committed wallet into an API failure. */
      }
    }
    this.logger.log({
      event: 'wallet.created',
      correlationId,
      walletId: wallet.id,
    });
    return {
      id: wallet.id,
      playerId: wallet.playerId,
      balance: wallet.balance.toJSON(),
      version: wallet.version,
    };
  }
}
