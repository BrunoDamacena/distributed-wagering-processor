import { Migration } from '@mikro-orm/migrations';

/** Structural SQL is explicit: schema generation must not remove custom protections. */
export class Migration20261116000100 extends Migration {
  override async up(): Promise<void> {
    this.addSql(`create domain money_amount as numeric
      constraint money_amount_range check (value >= 0 and value < 1000000000000000000 and scale(value) <= 2)`);
    this.addSql(`create table wallets (
      id uuid primary key,
      player_id uuid not null,
      currency text not null check (currency ~ '^[A-Z]{3}$'),
      balance money_amount not null,
      version integer not null check (version >= 1),
      created_at timestamptz not null,
      updated_at timestamptz not null check (updated_at >= created_at),
      constraint uq_wallet_owner unique (player_id, currency),
      constraint uq_wallet_currency unique (id, currency)
    )`);
    this.addSql(`create table wager_transactions (
      id uuid primary key,
      wallet_id uuid not null references wallets(id) on delete restrict,
      provider_id text not null check (length(btrim(provider_id)) between 1 and 128 and length(provider_id) <= 128),
      external_transaction_id text not null check (length(btrim(external_transaction_id)) between 1 and 128 and length(external_transaction_id) <= 128),
      idempotency_key text not null check (length(btrim(idempotency_key)) between 1 and 256 and length(idempotency_key) <= 256),
      payload_hash text not null check (payload_hash ~ '^[0-9a-f]{64}$'),
      player_id uuid not null,
      round_id text check (length(btrim(round_id)) between 1 and 128 and length(round_id) <= 128),
      game_id text check (length(btrim(game_id)) between 1 and 128 and length(game_id) <= 128),
      kind text not null check (kind in ('OPENING','BET','WIN','LOSS','REFUND','ROLLBACK')),
      amount money_amount not null,
      currency text not null check (currency ~ '^[A-Z]{3}$'),
      reference_external_transaction_id text check (length(btrim(reference_external_transaction_id)) between 1 and 128 and length(reference_external_transaction_id) <= 128),
      reference_transaction_id uuid references wager_transactions(id) on delete restrict,
      status text not null check (status in ('PENDING','PENDING_REFERENCE','PROCESSED','REJECTED','FAILED')),
      failure_code text check (failure_code in (
        'PLAYER_MISMATCH','CURRENCY_MISMATCH','INSUFFICIENT_FUNDS','REVERSAL_INSUFFICIENT_FUNDS',
        'BALANCE_LIMIT_EXCEEDED','INVALID_REFERENCE_KIND','REFERENCE_CONTEXT_MISMATCH','REFERENCE_NOT_PROCESSED',
        'REFERENCE_AMOUNT_MISMATCH','REFERENCE_ALREADY_REVERSED','REFERENCE_NOT_FOUND','INFRASTRUCTURE_FAILURE')),
      result_balance money_amount,
      result_wallet_version integer check (result_wallet_version >= 1),
      processed_at timestamptz,
      terminal_at timestamptz,
      reference_attempts integer not null default 0 check (reference_attempts >= 0),
      next_reference_attempt_at timestamptz,
      reference_expires_at timestamptz,
      correlation_id text not null check (length(correlation_id) between 1 and 128),
      created_at timestamptz not null,
      updated_at timestamptz not null check (updated_at >= created_at),
      constraint uq_wager_idempotency unique (idempotency_key),
      constraint uq_wager_external unique (provider_id, external_transaction_id),
      constraint uq_wager_ledger_identity unique (id, wallet_id, currency),
      constraint ck_wager_amount check (kind = 'LOSS' or amount > 0),
      constraint ck_wager_opening check (
        (kind = 'OPENING' and provider_id = '__internal__' and round_id is null and game_id is null
          and external_transaction_id = 'opening:' || wallet_id::text
          and idempotency_key = '__internal__:opening:' || wallet_id::text)
        or (kind <> 'OPENING' and provider_id <> '__internal__' and left(idempotency_key, 13) <> '__internal__:'
          and round_id is not null and game_id is not null)),
      constraint ck_wager_reference check (
        (kind in ('REFUND','ROLLBACK') and reference_external_transaction_id is not null)
        or kind = 'WIN'
        or (kind in ('OPENING','BET','LOSS') and reference_external_transaction_id is null)),
      constraint ck_wager_resolved_reference check (
        (reference_transaction_id is null or (reference_transaction_id <> id and reference_external_transaction_id is not null))
        and (reference_external_transaction_id is null or reference_external_transaction_id <> external_transaction_id)
        and (status <> 'PROCESSED' or (reference_external_transaction_id is null) = (reference_transaction_id is null))),
      constraint ck_wager_terminal check (
        (status in ('PROCESSED','REJECTED','FAILED') and terminal_at is not null and result_balance is not null and result_wallet_version is not null)
        or (status in ('PENDING','PENDING_REFERENCE') and terminal_at is null and result_balance is null and result_wallet_version is null)),
      constraint ck_wager_failure check ((status in ('REJECTED','FAILED')) = (failure_code is not null)),
      constraint ck_wager_processed_at check ((status = 'PROCESSED') = (processed_at is not null)),
      constraint ck_wager_times check ((terminal_at is null or terminal_at >= created_at)
        and (processed_at is null or processed_at = terminal_at)),
      constraint ck_wager_retry check (
        (status = 'PENDING_REFERENCE') = (next_reference_attempt_at is not null)
        and (status <> 'PENDING_REFERENCE' or (reference_external_transaction_id is not null and reference_expires_at is not null))
        and (reference_expires_at is null or reference_expires_at > created_at))
    )`);
    this.addSql(
      `create unique index uq_wager_opening on wager_transactions(wallet_id) where kind = 'OPENING'`,
    );
    this
      .addSql(`create unique index uq_successful_reversal_per_type on wager_transactions(reference_transaction_id, kind)
      where status = 'PROCESSED' and kind in ('REFUND','ROLLBACK')`);
    this.addSql(
      `create index ix_wager_wallet on wager_transactions(wallet_id, created_at, id)`,
    );
    this.addSql(
      `create index ix_wager_reference on wager_transactions(reference_transaction_id) where reference_transaction_id is not null`,
    );
    this.addSql(
      `create index ix_wager_due_reference on wager_transactions(next_reference_attempt_at, id) where status = 'PENDING_REFERENCE'`,
    );
    this.addSql(`create table wallet_ledger_entries (
      id uuid primary key,
      wallet_id uuid not null,
      transaction_id uuid not null,
      wallet_version integer not null check (wallet_version >= 1),
      direction text not null check (direction in ('DEBIT','CREDIT')),
      amount money_amount not null check (amount > 0),
      currency text not null,
      balance_before money_amount not null,
      balance_after money_amount not null,
      created_at timestamptz not null,
      constraint fk_ledger_wallet foreign key (wallet_id, currency) references wallets(id, currency) on delete restrict,
      constraint fk_ledger_transaction foreign key (transaction_id, wallet_id, currency)
        references wager_transactions(id, wallet_id, currency) on delete restrict,
      constraint uq_ledger_transaction unique (transaction_id, wallet_id),
      constraint uq_ledger_version unique (wallet_id, wallet_version),
      constraint ck_ledger_arithmetic check (
        (direction = 'DEBIT' and balance_after = balance_before - amount)
        or (direction = 'CREDIT' and balance_after = balance_before + amount))
    )`);
    this.addSql(`create table inbox_messages (
      consumer_name text not null check (length(btrim(consumer_name)) between 1 and 128 and length(consumer_name) <= 128),
      message_id text not null check (length(btrim(message_id)) between 1 and 128 and length(message_id) <= 128),
      payload_hash text not null check (payload_hash ~ '^[0-9a-f]{64}$'),
      transaction_id uuid references wager_transactions(id) on delete restrict,
      outcome text check (outcome in ('ACCEPTED','REPLAY','CONFLICT')),
      received_at timestamptz not null,
      processed_at timestamptz check (processed_at >= received_at),
      primary key (consumer_name, message_id)
    )`);
    this.addSql(
      `create index ix_inbox_transaction on inbox_messages(transaction_id) where transaction_id is not null`,
    );
    this.addSql(`create table outbox_messages (
      id uuid primary key,
      transaction_id uuid not null references wager_transactions(id) on delete restrict,
      aggregate_id uuid not null references wallets(id) on delete restrict,
      event_type text not null check (event_type in ('WagerTransactionProcessed','WagerTransactionRejected','WalletBalanceChanged','WagerTransactionPendingReference')),
      event_version integer not null check (event_version >= 1),
      payload jsonb not null,
      occurred_at timestamptz not null,
      attempts integer not null default 0 check (attempts >= 0),
      next_attempt_at timestamptz not null,
      claim_token uuid,
      claimed_until timestamptz,
      published_at timestamptz,
      last_error_code text check (length(last_error_code) <= 128),
      constraint uq_outbox_event unique (transaction_id, event_type),
      constraint ck_outbox_claim check ((claim_token is null) = (claimed_until is null)),
      constraint ck_outbox_envelope check ((jsonb_typeof(payload) = 'object'
        and payload->>'eventId' = id::text and payload->>'eventType' = event_type
        and payload->>'aggregateId' = aggregate_id::text and jsonb_typeof(payload->'version') = 'number'
        and (payload->>'version')::integer = event_version
        and (payload->>'occurredAt')::timestamptz = occurred_at
        and length(payload->>'correlationId') between 1 and 128
        and jsonb_typeof(payload->'data') = 'object'
        and payload->'data'->>'transactionId' = transaction_id::text) is true)
    )`);
    this.addSql(
      `create index ix_outbox_due on outbox_messages(next_attempt_at, occurred_at, id) where published_at is null`,
    );
    this.addSql(
      `create index ix_outbox_aggregate on outbox_messages(aggregate_id, occurred_at, id)`,
    );
  }

  override async down(): Promise<void> {
    for (const table of [
      'outbox_messages',
      'inbox_messages',
      'wallet_ledger_entries',
      'wager_transactions',
      'wallets',
    ]) {
      this.addSql(`drop table ${table}`);
    }
    this.addSql('drop domain money_amount');
  }
}
