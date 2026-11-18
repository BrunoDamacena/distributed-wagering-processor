import type {
  InboxIdentity,
  InboxMessage,
} from '../../messaging/domain/inbox-message.js';
import type { Wallet } from '../../wallets/domain/wallet.js';
import type { WalletLedgerEntry } from '../../wallets/domain/wallet-ledger-entry.js';
import type { WagerTransaction } from '../domain/wager-transaction.js';
import type { WagerTransactionKind } from '../domain/wager-types.js';
import type { IntegrationEvent } from '../../shared/events/integration-event.js';
import type { WagerCommand } from './wager-command.js';

export const WAGER_STORE = Symbol('WAGER_STORE');
export interface ReferenceSchedule {
  attempts: number;
  nextAttemptAt: Date | null;
  expiresAt: Date;
}
export interface WagerOutcome {
  transaction: WagerTransaction;
  correlationId: string;
  entry?: WalletLedgerEntry;
  events: IntegrationEvent<object>[];
  schedule?: ReferenceSchedule;
}
export interface WagerSession {
  receiveInbox(identity: InboxIdentity): Promise<InboxMessage>;
  persistInbox(message: InboxMessage): Promise<void>;
  readonly wallet: Wallet;
  readonly now: Date;
  findIdentity(command: WagerCommand): Promise<WagerTransaction[]>;
  reserve(
    transaction: WagerTransaction,
    correlationId: string,
  ): Promise<boolean>;
  findReference(
    providerId: string,
    externalId: string,
  ): Promise<WagerTransaction | undefined>;
  isReversed(referenceId: string, kind: WagerTransactionKind): Promise<boolean>;
  persistOutcome(input: WagerOutcome): Promise<void>;
}
export interface WagerStore {
  withLockedWallet<T>(
    walletId: string,
    work: (session: WagerSession) => Promise<T>,
  ): Promise<T>;
  findById(id: string): Promise<WagerTransaction | undefined>;
  findByExternal(
    providerId: string,
    externalId: string,
  ): Promise<WagerTransaction | undefined>;
}
