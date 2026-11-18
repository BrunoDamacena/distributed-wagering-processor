import { Migration } from '@mikro-orm/migrations';

// Snapshot of the allowed codes at this migration, independent of runtime enum changes.
const previousCodes = `'PLAYER_MISMATCH','CURRENCY_MISMATCH','INSUFFICIENT_FUNDS','REVERSAL_INSUFFICIENT_FUNDS',
  'BALANCE_LIMIT_EXCEEDED','INVALID_REFERENCE_KIND','REFERENCE_CONTEXT_MISMATCH','REFERENCE_NOT_PROCESSED',
  'REFERENCE_AMOUNT_MISMATCH','REFERENCE_ALREADY_REVERSED','REFERENCE_NOT_FOUND','INFRASTRUCTURE_FAILURE'`;
export class Migration20261118000100 extends Migration {
  override async up(): Promise<void> {
    this
      .addSql(`alter table wager_transactions drop constraint wager_transactions_failure_code_check,
      add constraint wager_transactions_failure_code_check check (failure_code in (${previousCodes},'REFERENCE_EXPIRED'))`);
  }
  override async down(): Promise<void> {
    // Fails transactionally if expired terminal rows exist; immutable financial history is never rewritten.
    this
      .addSql(`alter table wager_transactions drop constraint wager_transactions_failure_code_check,
      add constraint wager_transactions_failure_code_check check (failure_code in (${previousCodes}))`);
  }
}
