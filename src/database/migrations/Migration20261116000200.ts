import { Migration } from '@mikro-orm/migrations';

/** Final-state checks read the committed candidate state, not intermediate row images. */
export class Migration20261116000200 extends Migration {
  override async up(): Promise<void> {
    this
      .addSql(`create function reject_financial_delete() returns trigger language plpgsql as $$
      begin raise exception 'FINANCIAL_HISTORY_IMMUTABLE: % %', tg_table_name, tg_op using errcode = '23514'; end $$`);
    this
      .addSql(`create function guard_wallet_update() returns trigger language plpgsql as $$
      begin
        if (new.id,new.player_id,new.currency,new.created_at) is distinct from (old.id,old.player_id,old.currency,old.created_at)
          then raise exception 'WALLET_IDENTITY_IMMUTABLE' using errcode = '23514'; end if;
        if (new.balance <> old.balance and new.version::bigint <> old.version::bigint + 1)
          or (new.balance = old.balance and new.version <> old.version)
          then raise exception 'INVALID_WALLET_VERSION' using errcode = '23514'; end if;
        if new.updated_at < old.updated_at then raise exception 'INVALID_WALLET_TIME' using errcode = '23514'; end if;
        return new;
      end $$`);
    this
      .addSql(`create function guard_wager_update() returns trigger language plpgsql as $$
      begin
        if old.status in ('PROCESSED','REJECTED','FAILED') then
          raise exception 'TERMINAL_TRANSACTION_IMMUTABLE' using errcode = '23514'; end if;
        if (to_jsonb(new) - array['status','reference_transaction_id','failure_code','result_balance','result_wallet_version',
          'processed_at','terminal_at','reference_attempts','next_reference_attempt_at','reference_expires_at','updated_at'])
          is distinct from
          (to_jsonb(old) - array['status','reference_transaction_id','failure_code','result_balance','result_wallet_version',
          'processed_at','terminal_at','reference_attempts','next_reference_attempt_at','reference_expires_at','updated_at'])
          then raise exception 'TRANSACTION_INPUT_IMMUTABLE' using errcode = '23514'; end if;
        if old.status = 'PENDING_REFERENCE' and new.status not in ('PENDING_REFERENCE','PROCESSED','REJECTED','FAILED')
          then raise exception 'INVALID_TRANSACTION_TRANSITION' using errcode = '23514'; end if;
        if new.reference_attempts < old.reference_attempts or new.updated_at < old.updated_at
          or (old.reference_expires_at is not null and new.reference_expires_at is distinct from old.reference_expires_at)
          then raise exception 'INVALID_TRANSACTION_RETRY_STATE' using errcode = '23514'; end if;
        return new;
      end $$`);
    this
      .addSql(`create function guard_inbox_update() returns trigger language plpgsql as $$
      begin
        if old.processed_at is not null then raise exception 'INBOX_ALREADY_FINALIZED' using errcode = '23514'; end if;
        if (new.consumer_name,new.message_id,new.payload_hash,new.received_at) is distinct from
          (old.consumer_name,old.message_id,old.payload_hash,old.received_at)
          then raise exception 'INBOX_IDENTITY_IMMUTABLE' using errcode = '23514'; end if;
        return new;
      end $$`);
    this
      .addSql(`create function guard_outbox_update() returns trigger language plpgsql as $$
      begin
        if (new.id,new.transaction_id,new.aggregate_id,new.event_type,new.event_version,new.payload,new.occurred_at)
          is distinct from (old.id,old.transaction_id,old.aggregate_id,old.event_type,old.event_version,old.payload,old.occurred_at)
          then raise exception 'OUTBOX_EVENT_IMMUTABLE' using errcode = '23514'; end if;
        if old.published_at is not null or new.attempts < old.attempts
          then raise exception 'INVALID_OUTBOX_TRANSITION' using errcode = '23514'; end if;
        return new;
      end $$`);
    this
      .addSql(`create function guard_ledger_append() returns trigger language plpgsql set search_path from current as $$
      declare prior wallet_ledger_entries%rowtype; operation_kind text;
      begin
        perform 1 from wallets where id = new.wallet_id for update;
        select * into prior from wallet_ledger_entries where wallet_id = new.wallet_id order by wallet_version desc limit 1;
        select kind into operation_kind from wager_transactions where id = new.transaction_id;
        if prior.id is not null then
          if operation_kind = 'OPENING' or new.wallet_version::bigint <> prior.wallet_version::bigint + 1 or new.balance_before <> prior.balance_after
            then raise exception 'LEDGER_CHAIN_MISMATCH' using errcode = '23514'; end if;
        elsif new.balance_before <> 0 or
          (operation_kind = 'OPENING' and new.wallet_version <> 1) or
          (operation_kind <> 'OPENING' and new.wallet_version <> 2) then
          raise exception 'INVALID_FIRST_LEDGER_ENTRY' using errcode = '23514';
        end if;
        return new;
      end $$`);
    this
      .addSql(`create function check_wallet_consistency() returns trigger language plpgsql set search_path from current as $$
      declare w wallets%rowtype; tip wallet_ledger_entries%rowtype; wallet uuid;
      begin
        if tg_table_name = 'wallets' then wallet := new.id; else wallet := new.wallet_id; end if;
        select * into w from wallets where id = wallet for update;
        select * into tip from wallet_ledger_entries where wallet_id = wallet order by wallet_version desc limit 1;
        if tip.id is null then
          if w.balance <> 0 or w.version <> 1 then raise exception 'WALLET_WITHOUT_LEDGER' using errcode = '23514'; end if;
        elsif w.balance <> tip.balance_after or w.version <> tip.wallet_version then
          raise exception 'WALLET_LEDGER_MISMATCH' using errcode = '23514';
        end if;
        return null;
      end $$`);
    this
      .addSql(`create function check_inbox_complete() returns trigger language plpgsql set search_path from current as $$
      declare message inbox_messages%rowtype;
      begin
        select * into message from inbox_messages where consumer_name = new.consumer_name and message_id = new.message_id;
        if message.processed_at is null or message.outcome is null or
          (message.outcome in ('ACCEPTED','REPLAY') and message.transaction_id is null)
          then raise exception 'INBOX_INCOMPLETE' using errcode = '23514'; end if;
        return null;
      end $$`);
    this
      .addSql(`create function check_transaction_consistency() returns trigger language plpgsql set search_path from current as $$
      declare t wager_transactions%rowtype; w wallets%rowtype; r wager_transactions%rowtype;
        entry wallet_ledger_entries%rowtype; ref_entry wallet_ledger_entries%rowtype;
        event outbox_messages%rowtype; tx uuid; expected_direction text; required_event text;
      begin
        if tg_table_name = 'wager_transactions' then tx := new.id; else tx := new.transaction_id; end if;
        select * into t from wager_transactions where id = tx;
        select * into w from wallets where id = t.wallet_id for update;
        select * into entry from wallet_ledger_entries where transaction_id = tx;
        if t.status = 'PROCESSED' then
          if t.player_id <> w.player_id or t.currency <> w.currency then
            raise exception 'PROCESSED_WALLET_CONTEXT_MISMATCH' using errcode = '23514'; end if;
          if t.reference_external_transaction_id is not null then
            select * into r from wager_transactions where id = t.reference_transaction_id;
            if r.id is null or r.status <> 'PROCESSED' or r.id = t.id then
              raise exception 'REFERENCE_NOT_PROCESSED' using errcode = '23514'; end if;
            if (r.provider_id,r.external_transaction_id,r.player_id,r.wallet_id,r.currency,r.round_id) is distinct from
              (t.provider_id,t.reference_external_transaction_id,t.player_id,t.wallet_id,t.currency,t.round_id) then
              raise exception 'REFERENCE_CONTEXT_MISMATCH' using errcode = '23514'; end if;
            if (t.kind in ('WIN','REFUND') and r.kind <> 'BET') or
              (t.kind = 'ROLLBACK' and r.kind not in ('BET','WIN','REFUND')) then
              raise exception 'INVALID_REFERENCE_KIND' using errcode = '23514'; end if;
            if t.kind in ('REFUND','ROLLBACK') and t.amount <> r.amount then
              raise exception 'REFERENCE_AMOUNT_MISMATCH' using errcode = '23514'; end if;
          end if;
          if t.kind = 'LOSS' then
            if entry.id is not null then raise exception 'UNEXPECTED_LEDGER_ENTRY' using errcode = '23514'; end if;
          else
            expected_direction := case when t.kind = 'BET' then 'DEBIT' else 'CREDIT' end;
            if t.kind = 'ROLLBACK' then
              select * into ref_entry from wallet_ledger_entries where transaction_id = r.id;
              expected_direction := case when ref_entry.direction = 'DEBIT' then 'CREDIT' else 'DEBIT' end;
            end if;
            if entry.id is null or (entry.amount,entry.currency,entry.direction,entry.balance_after,entry.wallet_version) is distinct from
              (t.amount,t.currency,expected_direction,t.result_balance,t.result_wallet_version) then
              raise exception 'TRANSACTION_LEDGER_MISMATCH' using errcode = '23514'; end if;
            if t.kind = 'OPENING' and (entry.wallet_version <> 1 or entry.balance_before <> 0) then
              raise exception 'INVALID_OPENING_ENTRY' using errcode = '23514'; end if;
          end if;
          required_event := 'WagerTransactionProcessed';
        else
          if entry.id is not null then raise exception 'UNEXPECTED_LEDGER_ENTRY' using errcode = '23514'; end if;
          if t.status = 'REJECTED' then required_event := 'WagerTransactionRejected';
          elsif t.status = 'PENDING_REFERENCE' then required_event := 'WagerTransactionPendingReference'; end if;
        end if;
        if t.status in ('PROCESSED','REJECTED','FAILED') and
          (t.result_balance,t.result_wallet_version) is distinct from (w.balance,w.version) then
          raise exception 'RESULT_SNAPSHOT_MISMATCH' using errcode = '23514'; end if;
        if required_event is not null and not exists (
          select 1 from outbox_messages where transaction_id = tx and event_type = required_event) then
          raise exception 'REQUIRED_OUTBOX_EVENT_MISSING' using errcode = '23514'; end if;
        if (entry.id is not null) <> exists (select 1 from outbox_messages where transaction_id = tx and event_type = 'WalletBalanceChanged') then
          raise exception 'BALANCE_EVENT_MISMATCH' using errcode = '23514'; end if;
        for event in select * from outbox_messages where transaction_id = tx loop
          if event.aggregate_id <> t.wallet_id or
            (event.event_type = 'WagerTransactionProcessed' and t.status <> 'PROCESSED') or
            (event.event_type = 'WagerTransactionRejected' and t.status <> 'REJECTED') or
            (event.event_type = 'WagerTransactionPendingReference' and t.reference_expires_at is null) then
            raise exception 'OUTBOX_TRANSACTION_MISMATCH' using errcode = '23514'; end if;
          if event.event_type = 'WagerTransactionRejected' and
            (event.payload->'data'->>'failureCode') is distinct from t.failure_code then
            raise exception 'REJECTION_EVENT_MISMATCH' using errcode = '23514'; end if;
          if event.event_type = 'WalletBalanceChanged' and (
            jsonb_typeof(event.payload->'data'->'money'->'amount') is distinct from 'string' or
            jsonb_typeof(event.payload->'data'->'balanceBefore'->'amount') is distinct from 'string' or
            jsonb_typeof(event.payload->'data'->'balanceAfter'->'amount') is distinct from 'string' or
            jsonb_typeof(event.payload->'data'->'walletVersion') is distinct from 'number' or
            event.payload->'data'->>'walletId' is distinct from w.id::text or
            event.payload->'data'->>'direction' is distinct from entry.direction or
            event.payload->'data'->>'walletVersion' is distinct from entry.wallet_version::text or
            event.payload->'data'->'money'->>'amount' is distinct from to_char(entry.amount,'FM9999999999999999990.00') or
            event.payload->'data'->'money'->>'currency' is distinct from entry.currency or
            event.payload->'data'->'balanceBefore'->>'amount' is distinct from to_char(entry.balance_before,'FM9999999999999999990.00') or
            event.payload->'data'->'balanceBefore'->>'currency' is distinct from entry.currency or
            event.payload->'data'->'balanceAfter'->>'amount' is distinct from to_char(entry.balance_after,'FM9999999999999999990.00') or
            event.payload->'data'->'balanceAfter'->>'currency' is distinct from entry.currency) then
            raise exception 'BALANCE_EVENT_PAYLOAD_MISMATCH' using errcode = '23514'; end if;
        end loop;
        return null;
      end $$`);

    for (const table of [
      'wallets',
      'wager_transactions',
      'wallet_ledger_entries',
      'inbox_messages',
      'outbox_messages',
    ]) {
      this.addSql(
        `create trigger no_delete before delete on ${table} for each row execute function reject_financial_delete()`,
      );
      this.addSql(
        `create trigger no_truncate before truncate on ${table} for each statement execute function reject_financial_delete()`,
      );
    }
    this.addSql(
      `create trigger immutable_ledger before update on wallet_ledger_entries for each row execute function reject_financial_delete()`,
    );
    this.addSql(
      `create trigger wallet_update before update on wallets for each row execute function guard_wallet_update()`,
    );
    this.addSql(
      `create trigger wager_update before update on wager_transactions for each row execute function guard_wager_update()`,
    );
    this.addSql(
      `create trigger inbox_update before update on inbox_messages for each row execute function guard_inbox_update()`,
    );
    this.addSql(
      `create trigger outbox_update before update on outbox_messages for each row execute function guard_outbox_update()`,
    );
    this.addSql(
      `create trigger ledger_append before insert on wallet_ledger_entries for each row execute function guard_ledger_append()`,
    );
    for (const [table, events] of [
      ['wallets', 'insert or update'],
      ['wallet_ledger_entries', 'insert'],
    ]) {
      this
        .addSql(`create constraint trigger wallet_consistency after ${events} on ${table}
        deferrable initially deferred for each row execute function check_wallet_consistency()`);
    }
    for (const [table, events] of [
      ['wager_transactions', 'insert or update'],
      ['wallet_ledger_entries', 'insert'],
      ['outbox_messages', 'insert'],
    ]) {
      this
        .addSql(`create constraint trigger transaction_consistency after ${events} on ${table}
        deferrable initially deferred for each row execute function check_transaction_consistency()`);
    }
    this
      .addSql(`create constraint trigger inbox_complete after insert or update on inbox_messages
      deferrable initially deferred for each row execute function check_inbox_complete()`);
  }
  override async down(): Promise<void> {
    const triggers: Record<string, string[]> = {
      wallets: ['wallet_update', 'wallet_consistency'],
      wager_transactions: ['wager_update', 'transaction_consistency'],
      wallet_ledger_entries: [
        'immutable_ledger',
        'ledger_append',
        'wallet_consistency',
        'transaction_consistency',
      ],
      inbox_messages: ['inbox_update', 'inbox_complete'],
      outbox_messages: ['outbox_update', 'transaction_consistency'],
    };
    for (const [table, names] of Object.entries(triggers)) {
      for (const name of ['no_delete', 'no_truncate', ...names])
        this.addSql(`drop trigger ${name} on ${table}`);
    }
    for (const name of [
      'reject_financial_delete',
      'guard_wallet_update',
      'guard_wager_update',
      'guard_inbox_update',
      'guard_outbox_update',
      'guard_ledger_append',
      'check_wallet_consistency',
      'check_inbox_complete',
      'check_transaction_consistency',
    ]) {
      this.addSql(`drop function ${name}()`);
    }
  }
}
