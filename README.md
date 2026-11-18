# Distributed Wagering Processor

NestJS modular monolith. The current implementation includes infrastructure, application foundations, and the core financial domain classes. Wallet creation, wallet/ledger queries, shared wager processing and transaction lookups are implemented. Wallet reconciliation and protected reconciliation metrics are also available. The inbound SQS consumer and persistent inbox are implemented; the transactional outbox publisher is implemented; durable pending-reference retry and expiry are implemented.

Read the [Tech Design Document](docs/TECH_DESIGN.md) for boundaries, deployment topology, health behavior, authentication deferral and delivery checkpoints. [ARCHITECTURE.md](docs/ARCHITECTURE.md) tracks the broader architecture.

## Requirements

- Bun 1.3.3 for local checks (the container includes it)
- Docker Engine with Docker Compose v2
- Available host ports: 3000, 5432, 4566

## Run the application

```bash
SQS_CONSUMER_ENABLED=false OUTBOX_PUBLISHER_ENABLED=false REFERENCE_RETRY_ENABLED=false \
  docker compose up --build -d --wait
docker compose exec api bun run db:migration:up
SQS_CONSUMER_ENABLED=true OUTBOX_PUBLISHER_ENABLED=true REFERENCE_RETRY_ENABLED=true \
  docker compose up -d --wait api
```

The default setup starts the API, PostgreSQL, and LocalStack together. LocalStack automatically provisions the request FIFO, its DLQ, and the integration event FIFO. PostgreSQL data persists in a named volume; emulator queues are recreated when LocalStack is replaced.

After changing application code, rerun the command above to rebuild the API image.

This uses container DNS and development credentials from Compose; it does not require copying `.env.example`. Set `API_PORT=3001` to change the API host port.

```bash
curl -i http://localhost:3000/health/live
curl -i http://localhost:3000/health/ready
docker compose logs -f api
```

Liveness returns 200 without checking dependencies. Readiness returns 200 when PostgreSQL and all three queues are reachable, otherwise 503. Both endpoints are public. Correlation IDs are returned in `X-Correlation-Id`; request logs use JSON and omit payloads.

## Checks

```bash
bun run build
bun run lint
```

Use **`bun run test`** for the supported suite: it compiles application and test TypeScript before executing Bun tests, preserving Nest dependency-injection metadata. Direct source test execution is not the supported workflow.

```bash
bun run test
bun run test:cov
docker compose config --quiet
```

Health contract tests replace dependency probes to cover HTTP behavior. Real PostgreSQL/LocalStack integration and multi-instance financial tests will be added with the corresponding features; these unit/HTTP tests do not prove distributed correctness.

## Inspect infrastructure

```bash
docker compose exec postgres psql -U wagering -d wagering -c 'SELECT 1'
docker compose exec localstack awslocal sqs list-queues
docker compose exec localstack awslocal sqs get-queue-attributes --queue-url http://localhost:4566/000000000000/wager-transactions.fifo --attribute-names All
```

To verify degraded health, stop either dependency with `docker compose stop postgres` or `docker compose stop localstack`, then call both health endpoints. Restart it using `docker compose start postgres` or `docker compose start localstack`; readiness should recover.

```bash
bun run infra:down
```

This retains PostgreSQL data. `docker compose down -v` deliberately deletes local database data.

## Current limitations

- Authentication is explicitly deferred. `AuthModule` enforces a dummy shared bearer token; it does not verify provider identity. The provider identity port remains available for external IdP integration.
- Final acceptance/delivery checks and the versioned architecture write-up remain outstanding.
- Metrics are per-process observations, not the financial audit record. Final manual acceptance, code review and delivery documentation remain outstanding.
- Compose credentials and loopback bindings are intended for local evaluation.

## Dummy authentication

All endpoints require `Authorization: Bearer <AUTH_TOKEN>` unless marked `@Public()`. Health endpoints remain public. Compose defaults to `local-dev-token`; override `AUTH_TOKEN` in `.env` or your shell. Local execution requires this variable (see `.env.example`). Recreate the API after changing it.

```bash
docker compose up --build -d --wait
curl -i http://localhost:3000/auth/check
curl -i -H 'Authorization: Bearer local-dev-token' http://localhost:3000/auth/check
```

The first request returns 401; the second returns 200 with `{ "authenticated": true }`. This is a local evaluation stub, without login, users, roles, token issuance or provider identity verification. Replace it with external IdP integration for real authentication.

## Database and migrations

MikroORM 7 uses PostgreSQL through one application pool. The API readiness probe uses this same pool. HTTP requests receive isolated ORM request contexts; future queue workers must use their own fork/context. Schema changes and migration execution never run automatically on API startup.

The source configuration factory lives in `src/database/orm-options.ts`; the CLI loads its compiled entry point, `dist/mikro-orm.config.js`. Compile before running migration commands locally:

```bash
bun run build
bun run db:migration:pending
bun run db:migration:create
# Review generated up/down SQL, then compile the new migration.
bun run build
bun run db:migration:up
bun run db:migration:list
```

`bun run db:migration:down` reverses the latest migration and can remove data. Use it deliberately against the intended database. `db:migration:check` exits nonzero if migrations are pending; it does not compare ORM-generated DDL. Financial migrations are hand-authored because scalar FK mappings, composite database constraints, the numeric domain and triggers are not fully represented by ORM schema generation. `db:migration:create` deliberately creates a blank migration: write and review both up/down SQL. Do not apply schema:update or autogenerated schema diffs to these tables.

For an already built Compose API image, use the container's database settings:

```bash
docker compose exec api bun run db:migration:pending
docker compose exec api bun run db:migration:up
docker compose exec api bun run db:migration:list
```

Generate migration source files locally, then rebuild the image before applying them in Compose. Run migrations once before starting application replicas that depend on a new schema. Migration commands have a 30-second statement/query timeout; application queries use a 1.5-second timeout. Revisit these budgets when financial processing is implemented.

### PostgreSQL integration check

With PostgreSQL running, `DATABASE_URL` points to the database from `.env` (Bun loads it). The complete integration suite requires both PostgreSQL and LocalStack:

```bash
bun run test:integration
```

The test creates a randomly named schema, applies and reverses a test-only migration, verifies migration tracking and SQL rollback, then drops its own schema. It does not change financial tables. A hard process kill may leave a `setup_test_*` schema requiring manual cleanup. An unreachable database causes a test failure rather than a skipped test.

MikroORM's optional `tinyglobby` fallback is included because Bun 1.3.3 does not support the `fs.globSync({ withFileTypes: true })` path used by default migration discovery. Keep it as a runtime dependency while using this Bun version.

## Financial domain

`src/shared/domain/money.ts` provides exact, immutable decimal money. Wallet and ledger classes live under `src/wallets/domain`; wagering rules and transaction transitions live under `src/wagering/domain`. They do not depend on NestJS or MikroORM. Run their tests with the standard `bun run test` command.

These objects validate in-memory operations and return ledger changes for atomic persistence; they do not provide cross-process locking, durable idempotency or reversal uniqueness. Wallet creation persists those changes atomically; the shared wager-processing use case is the next slice.

### Financial schema rollout

The initial two migrations create the monetary domain, five application tables and database enforcement. A third migration adds the REFERENCE_EXPIRED failure code. The first creates structure; the second installs history protections and deferred consistency checks. Rebuild the image and apply the complete batch before exercising future wallet endpoints:

```bash
docker compose up --build -d --wait
docker compose exec api bun run db:migration:pending
docker compose exec api bun run db:migration:up
docker compose exec api bun run db:migration:check
```

Migration execution stays explicit. The application database is not changed by integration tests: they create and drop isolated schemas. The financial tests exercise the real migration up/down/up cycle, exact string hydration, SQL bypass protection, event/inbox consistency and concurrent reversal uniqueness. Production roles must not own tables or have permission to disable triggers; Compose uses development owner credentials.

All integration checks run on PostgreSQL 17. Handwritten SQL is the source of truth for financial DDL; EntitySchema records map runtime data and keep the domain independent of ORM internals. All event payloads include data.transactionId; balance-change events also carry walletId, direction, walletVersion and fixed-scale MoneyProps. SQL validates those fields against the ledger.

## Create a wallet

Rebuild the API after pulling this implementation. Apply pending migrations if this is a fresh database:

```bash
docker compose up --build -d --wait
docker compose exec api bun run db:migration:up
curl -i -X POST http://localhost:3000/wallets \
  -H 'Authorization: Bearer local-dev-token' \
  -H 'Content-Type: application/json' \
  -H 'X-Correlation-Id: create-wallet-example' \
  -d '{"playerId":"0192f28f-5dc0-7d58-bdb2-814ad6a0f4a1","initialBalance":{"amount":"1000.00","currency":"BRL"}}'
```

Replace the bearer token if you configured a different AUTH_TOKEN. A successful request returns **201**:

```json
{
  "id": "<generated-wallet-uuid>",
  "playerId": "0192f28f-5dc0-7d58-bdb2-814ad6a0f4a1",
  "balance": { "amount": "1000.00", "currency": "BRL" },
  "version": 1
}
```

Positive balance creates an internal processed OPENING, one credit ledger entry, and two unpublished outbox events in one SQL transaction. An amount of `"0.00"` creates only the wallet. Version is 1 in both cases. The endpoint commits events to the outbox; the independent publisher sends them to SQS after commit.

Player IDs must be UUIDs. Amounts must be nonnegative decimal strings with at most 18 integral digits and two fractional digits; accepted spellings normalize to two decimal places. Only BRL is currently accepted, and unknown fields are rejected. The same player/currency cannot be created twice. Reusing this example player ID therefore returns **409 WALLET_ALREADY_EXISTS**; change the player UUID to create another wallet.

Errors: **400** invalid contract, **401** missing/invalid bearer token, **409** duplicate wallet, **503** transient database unavailability, **500** unexpected persistence/invariant failure. SQL details and financial payloads are not returned or logged by the creation use case. A connection loss can leave commit outcome unknown; retrying creation is protected by player/currency uniqueness and may return 409 if the first request committed. This endpoint has no separate idempotency-key contract.

Wallet balance and ledger HTTP queries are available below. You can also inspect local opening records directly:

```bash
docker compose exec postgres psql -U wagering -d wagering -c 'SELECT id, player_id, currency, balance, version FROM wallets;'
docker compose exec postgres psql -U wagering -d wagering -c 'SELECT wallet_id, direction, amount, balance_before, balance_after FROM wallet_ledger_entries;'
```

## Read a wallet and its ledger

Both endpoints require the same bearer token as creation. Replace `<wallet-id>` with the ID returned by POST /wallets:

```bash
curl -i -H 'Authorization: Bearer local-dev-token' \
  'http://localhost:3000/wallets/<wallet-id>'

curl -i -H 'Authorization: Bearer local-dev-token' \
  'http://localhost:3000/wallets/<wallet-id>/ledger?limit=50'
```

GET /wallets/:walletId returns the current `{ id, playerId, balance, version }`. All money amounts remain fixed-scale decimal strings.

GET /wallets/:walletId/ledger returns:

```json
{
  "walletId": "<wallet-id>",
  "items": [
    {
      "id": "<ledger-entry-id>",
      "transactionId": "<transaction-id>",
      "walletVersion": 1,
      "direction": "CREDIT",
      "money": { "amount": "1000.00", "currency": "BRL" },
      "balanceBefore": { "amount": "0.00", "currency": "BRL" },
      "balanceAfter": { "amount": "1000.00", "currency": "BRL" },
      "createdAt": "2026-11-17T00:00:00.000Z"
    }
  ],
  "nextCursor": null
}
```

Limit defaults to 50 and accepts integers 1–100. When nextCursor is non-null, pass it unchanged as the `cursor` query parameter for the next page. Use `curl --get --data-urlencode 'cursor=<returned-cursor>'` when constructing requests in a shell. Do not include angle-bracket placeholders literally in commands.

Entries are ordered by ascending walletVersion. The cursor is versioned, opaque and bound to its wallet; it is a pagination position, not an authentication credential or a signed token. New entries committed after a page has been read have higher versions and cannot insert behind its cursor. Pagination is a live traversal, not a frozen snapshot; replaying an old cursor may include newly appended entries. A null cursor means there were no further rows when that page was queried. Empty zero-balance wallets return items=[] and nextCursor=null. LOSS/rejections produce no ledger entries.

Errors: 400 for malformed wallet UUIDs, query parameters or invalid/cross-wallet cursors; 401 for invalid authentication; 404 WALLET_NOT_FOUND for an unknown wallet; 503 for transient database failure. Error responses do not expose SQL or connection details.


## Submit and query a wager

Rebuild the API and apply pending migrations before enabling workers; see the rollout steps under pending-reference recovery below. Use the wallet and player IDs from wallet creation:

```bash
curl -i http://localhost:3000/wagering/transactions \
  -H 'Authorization: Bearer local-dev-token' \
  -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: example-bet-1' \
  -H 'X-Correlation-Id: wager-example' \
  -d '{"providerId":"provider-a","externalTransactionId":"bet-1","walletId":"<wallet-id>","playerId":"<player-id>","roundId":"round-1","gameId":"game-1","kind":"BET","money":{"amount":"25.00","currency":"BRL"}}'
```

A funded BET returns 200 with `{ transactionId, status: "PROCESSED", balance: { amount, currency }, walletVersion, idempotentReplay: false }`. Repeat the same body and key to receive the original stored balance/version with `idempotentReplay: true`; the wallet is debited once. Changed payloads or reuse of an external transaction ID under another key return 409. Keep the same key when retrying after a timeout or infrastructure failure. The bounded connection pool can also return retryable 503 under load; retry with backoff and the same key.

Kinds are BET, WIN, LOSS, REFUND and ROLLBACK. LOSS changes no balance. REFUND and ROLLBACK require `referenceExternalTransactionId`; WIN may supply one. References are scoped to the provider and must match wallet/player/currency/round. Reversals require the original amount. REFUND reverses BET; ROLLBACK reverses BET, WIN or REFUND. Each reference permits one successful REFUND and one successful ROLLBACK, with permanently consumed successful slots.

Business rejections return 422 with a stable `failureCode` and stored balance/version. Missing/nonterminal references return 202 PENDING_REFERENCE with no balance effect. The reference worker retries automatically with durable backoff and a 15-minute TTL; expiry is a terminal REFERENCE_EXPIRED rejection. Events commit to the outbox and the publisher delivers them to SQS after commit.

```bash
curl -i -H 'Authorization: Bearer local-dev-token' \
  'http://localhost:3000/wagering/transactions/<transaction-id>'
curl -i -H 'Authorization: Bearer local-dev-token' \
  'http://localhost:3000/providers/provider-a/wagering/transactions/bet-1'
```

Lookups return the persisted command context, outcome, reference and timestamps. Submission errors: 400 invalid contract/missing key, 401 invalid authentication, 404 wallet missing, 409 identity conflict, 503 transient infrastructure error, 500 unexpected persistence failure. An unknown transaction lookup returns 404.


## Reconcile a wallet

Rebuild the API with `docker compose up --build -d --wait` after changing source. This slice adds no migrations.

```bash
curl -i -X POST -H 'Authorization: Bearer local-dev-token' \
  'http://localhost:3000/wallets/<wallet-id>/reconciliation'
```

Example response (200):

```json
{
  "walletId": "<wallet-id>",
  "walletVersion": 2,
  "storedBalance": { "amount": "975.00", "currency": "BRL" },
  "calculatedBalance": { "amount": "975.00", "currency": "BRL" },
  "difference": { "amount": "0.00", "currency": "BRL" },
  "checkedEntries": 2,
  "consistent": true,
  "checkedAt": "2026-11-17T12:00:00.000Z"
}
```

`calculatedBalance` is the exact sum of ledger credits minus debits, including OPENING. `difference` is stored minus calculated balance and can be negative. Amounts remain decimal strings. `checkedEntries` is an integer count. Zero-balance wallets without entries reconcile to zero. LOSS and rejected operations have no ledger entries to sum.

A single SQL statement reads both sides from one committed snapshot without locking the wallet. A concurrent commit after the statement begins appears on the next check. The response checks balance equality, not every ledger-chain or transaction invariant. A discrepancy still returns 200 with `consistent: false`; it is logged and counted, and no wallet, transaction, ledger or outbox data is changed. Diagnostic aggregate totals can exceed the normal Money range so corruption can be reported precisely.

Errors: 400 malformed wallet UUID, 401 invalid authentication, 404 wallet missing, 503 transient database/pool failure, 500 unexpected query failure. SQL details are not exposed.

## Reconciliation metrics

```bash
curl -H 'Authorization: Bearer local-dev-token' http://localhost:3000/metrics
```

The protected endpoint returns Prometheus text counters: `wallet_reconciliation_checks_total` and `wallet_reconciliation_discrepancies_total`. Each completed check increments the first; a mismatch also increments the second. Failed requests are excluded. Counters are per process, reset on restart, and must be scraped from every replica and aggregated externally. They are observability data, not financial or idempotency state. Shared HTTP/SQS/reference attempt, outcome, duplicate, latency and database-conflict metrics are available alongside the existing worker metrics.


## Process requests through SQS

The API also starts four inbound polling slots per process by default. Rebuild with `docker compose up --build -d --wait`. Set `SQS_CONSUMER_ENABLED=false` to run HTTP without the inbound worker (for Compose: `SQS_CONSUMER_ENABLED=false docker compose up --build -d --wait`). Migrations remain an explicit deployment step; no new migrations are added by this slice.

Get the request queue URL, then use the returned value below. Replace wallet/player placeholders with an existing wallet and its owner:

```bash
docker compose exec localstack awslocal sqs get-queue-url \
  --queue-name wager-transactions.fifo

docker compose exec localstack awslocal sqs send-message \
  --queue-url '<returned-request-queue-url>' \
  --message-group-id '<wallet-id>' \
  --message-deduplication-id 'example-sqs-delivery-1' \
  --message-body '{"messageId":"example-message-1","type":"WagerTransactionRequested","occurredAt":"2026-11-17T12:00:00Z","correlationId":"sqs-example","data":{"providerId":"provider-a","externalTransactionId":"sqs-bet-1","idempotencyKey":"provider-a:sqs-bet-1","walletId":"<wallet-id>","playerId":"<player-id>","roundId":"round-1","gameId":"game-1","kind":"BET","money":{"amount":"25.00","currency":"BRL"}}}'
```

The FIFO group must identify the command's wallet UUID. The envelope's `messageId` is the durable inbox identity within consumer `wager-requests-v1`; the SQS broker MessageId and receipt handle serve transport purposes. The operation's `idempotencyKey` is still mandatory inside `data`. To demonstrate database deduplication, send the same envelope with a different `--message-deduplication-id`; reusing that transport ID can make SQS suppress the duplicate before it reaches the application.

Query `GET /providers/provider-a/wagering/transactions/sqs-bet-1`, the wallet ledger, and the reconciliation endpoint to inspect the result. HTTP and SQS use the same processor and operation identity rules.

Inbox acceptance/finalization commits with the financial transaction, ledger and outbox. Repeated message IDs with the same normalized command replay without modifying the finalized inbox. A different message ID for the same operation creates a REPLAY inbox. Changed command/key under an existing message ID goes to the DLQ; changed operation identity under a new message ID records a CONFLICT inbox before DLQ handling. Transport timestamps and correlation IDs do not change the business hash.

Processed operations, business rejections and durable pending-reference outcomes are acknowledged only after commit. Transient database/pool failures retry with visibility backoff (2, 4, 8, 16, then 30 seconds maximum), with five deliveries before DLQ handling. The request queue's redrive policy is an additional safety net. Invalid envelopes/groups, operation conflicts and unexpected persistence failures are permanent DLQ paths. DLQ send precedes source deletion; a DLQ or acknowledgement outage leaves the source retryable. DLQ copies may duplicate after a crash and must be handled idempotently by any later tooling. A permanently failing processing attempt does not create an artificial FAILED financial row; its rolled-back attempt remains inspectable through the DLQ.

Each delivery starts with 60 seconds visibility, extended every 20 seconds while active. Shutdown cancels polling and drains known active work before database/SQS clients close; a delivery returned during shutdown is released. If a cancelled receive or lost network response hides a message without returning its receipt handle, recovery waits for visibility expiry. A force-killed process also recovers through visibility and the durable inbox/operation keys.

`GET /metrics` now includes `sqs_requests_*` counters for deliveries, duplicates, scheduled retries, confirmed application DLQ sends and outcome statuses. These count delivery attempts, including replays, and remain per process. Broker-managed redrives are not included in the application DLQ-send counter. Shared wagering latency and database-conflict metrics, plus outbox backlog/publication metrics, are available below. Logs omit message bodies, receipt handles and raw SDK/database errors.

Outbox events are published automatically by the relay described below. Pending references are retried automatically by the worker described below.


## Publish committed events from the outbox

`OUTBOX_PUBLISHER_ENABLED=true` (default) starts two publication slots per API process. Rebuild with `docker compose up --build -d --wait`; existing unpublished events will also drain. Set the flag to `false` for an HTTP/consumer process that should not publish. `SQS_CONSUMER_ENABLED` independently controls inbound requests. Apply migrations explicitly before starting workers on a fresh database; no new migration is needed for this slice.

A short database transaction claims one due event with `FOR UPDATE SKIP LOCKED`, a unique token and a 30-second lease. It commits before calling SQS. Each wallet's earliest unpublished `(occurred_at, id)` row holds back that wallet's later rows; other wallets progress independently. This stored order is not a universal commit sequence when timestamps tie. Consumers should use event IDs and wallet versions rather than infer financial correctness from arrival order.

SQS receives the stored JSON envelope with `MessageGroupId=walletId` and `MessageDeduplicationId=eventId`. The publisher marks success only after SendMessage succeeds and only while its token/lease is still current. Send failure schedules a persisted 1/2/4/8/... second retry, capped at 60 seconds. Attempts count acquired claims, including a process that died before sending. Events are retained indefinitely until published; an invalid configuration/event can therefore block its wallet's later events and requires investigation through lag/backlog metrics. Raw SDK errors and payloads are not logged.

A crash before send is recovered after lease expiry. A crash after SQS accepts the event but before database acknowledgement can resend the same event ID. FIFO deduplication suppresses repeats within its five-minute window; later duplicates remain possible. Downstream consumers must persist deduplication by `eventId`. This slice does not implement a downstream event consumer or claim exactly-once delivery.

Worker shutdown stops acquiring work and drains active sends/settlement before clients close. Unsettled claims remain recoverable after expiry. SQS calls have a five-second combined queue-resolution/send deadline, shorter than the lease. Database server time governs lease/finalization/retry eligibility.

Inspect delivery state and observe events (receiving temporarily hides them):

```bash
docker compose exec postgres psql -U wagering -d wagering -c \
  'SELECT id, event_type, attempts, next_attempt_at, claimed_until, published_at, last_error_code FROM outbox_messages ORDER BY occurred_at, id;'
docker compose exec localstack awslocal sqs get-queue-url --queue-name wager-events.fifo
# Use the returned event queue URL:
docker compose exec localstack awslocal sqs receive-message \
  --queue-url '<event-queue-url>' --wait-time-seconds 1 --max-number-of-messages 10 \
  --message-system-attribute-names MessageGroupId
```

Protected `/metrics` adds `outbox_events_published_total`, `outbox_publication_retries_total`, `outbox_lease_lost_total` and `outbox_worker_failures_total`. They are per-process counters. Gauges `outbox_pending_events` and `outbox_oldest_pending_age_seconds` describe the shared database backlog: do not sum them across replicas. `outbox_stats_last_success_timestamp_seconds` indicates freshness (zero means no successful snapshot yet); stale gauges during a database outage do not indicate recovery.

Tests create disposable event queues/schemas, run two independent publisher processes, verify uncommitted events cannot publish, check expired/stale claims and SQS recovery, and kill dedicated child processes before send and after send/before settlement. Test-controlled lease expiry avoids waiting 30 seconds while exercising the same database expiry predicates. Stable IDs and broker-window deduplication are verified; downstream deduplication outside that window remains the subscriber's responsibility.


## Recover pending references automatically

`REFERENCE_RETRY_ENABLED=true` (default) starts two database polling slots per process. This slice adds **Migration20261118000100**, which extends the allowed failure codes with `REFERENCE_EXPIRED`. Apply it before enabling the new worker:

```bash
SQS_CONSUMER_ENABLED=false OUTBOX_PUBLISHER_ENABLED=false REFERENCE_RETRY_ENABLED=false \
  docker compose up --build -d --wait
docker compose exec api bun run db:migration:up
docker compose exec api bun run db:migration:check
SQS_CONSUMER_ENABLED=true OUTBOX_PUBLISHER_ENABLED=true REFERENCE_RETRY_ENABLED=true \
  docker compose up -d --wait api
```

Stop/disable other replicas during the migration rollout as well. The third migration can roll down on data that uses only the previous codes. If terminal REFERENCE_EXPIRED history already exists, down intentionally fails transactionally: the application never rewrites or deletes immutable history to force a downgrade. Inspect data/compatibility before rolling back that schema change.

A REFUND, ROLLBACK or reference-bearing WIN arriving first remains PENDING_REFERENCE under its original identity. The worker selects due work, locks the wallet first with SKIP LOCKED, locks/rechecks the transaction, and executes the same financial operation used by HTTP/SQS. Schedule, result, wallet, ledger and outbox changes commit together. There is no external I/O inside this transaction and no separate recoverable lease is needed; process death rolls back and releases database locks.

The initial retry is due after one second. Still-missing/nonterminal references advance persisted delays to 2/4/8/16/32/60 seconds, capped at one minute and at the original expiry. Background attempts increment the stored reference_attempts; client replays do not. Waiting attempts create no additional pending-reference events and do not modify a finalized SQS inbox.

The TTL is **15 minutes from original pending acceptance** and never resets. At or after expiry, REJECTED/REFERENCE_EXPIRED wins even if a usable reference has since arrived; its balance snapshot and rejection event commit without moving money. Downtime counts toward TTL. Before expiry, a newly processed reference can resolve the operation; an invalid context/kind/amount or a terminally failed/rejected reference produces the corresponding ordinary business rejection. Successful reversal uniqueness is still enforced per reference/kind. Rejected/expired attempts consume no successful reversal slot.

Poll the existing transaction lookup to observe completion. Terminal success/rejection returns its stored original result on later replay. You can query schedule/audit fields directly:

```bash
docker compose exec postgres psql -U wagering -d wagering -c \
  "SELECT id, status, failure_code, reference_attempts, next_reference_attempt_at, reference_expires_at FROM wager_transactions WHERE reference_expires_at IS NOT NULL ORDER BY created_at;"
```

Terminal transitions clear next_reference_attempt_at while retaining expiry and attempts for audit. After restart, workers select the same durable rows; a failed database/outbox write rolls back financial effects and schedule together. Shutdown stops polling and drains active transactions. Metrics include `reference_retry_attempts_total`, `reference_retry_processed_total`, `reference_retry_rejected_total`, `reference_retry_expired_total` and `reference_retry_failures_total`; they are per-process counters, with attempts counted after commit. Failed/rolled-back work is counted separately.


## Wager processing observability

The existing protected `GET /metrics` endpoint exposes Prometheus text. No new dependency, migration, collector or dashboard is introduced. Rebuild the API to load the instrumentation; apply any migrations already pending from previous slices using the rollout instructions above.

Application use cases report through a small `WagerTelemetry` interface. Production Nest providers inject the shared metrics adapter; standalone constructors default to a no-op. Observation runs after the transaction settles, and telemetry failures cannot turn a committed operation into an API failure or replace the original error. Logs now also include rejection failureCode and the reference worker's validated providerId. No IDs, amounts, raw error strings or tokens become metric labels.

| Metric | Meaning |
| --- | --- |
| `wager_processing_attempts_total{ingress,outcome}` | Calls entering shared processing, including replays, conflicts and failures. Successful idle reference polls are excluded; reference selection failures still count. |
| `wager_operations_accepted_total{ingress}` | Observed newly committed external operations. Replays and reference reprocessing do not increment it. |
| `wager_outcome_transitions_total{ingress,status}` | Observed committed status transitions. Initial PENDING_REFERENCE and later PROCESSED/REJECTED are two transitions of the same operation, not two operations. Still-waiting retries and replays add none. |
| `wager_duplicates_total{ingress}` | Attempts returning an existing operation result; status may have advanced since pending acceptance. |
| `wager_identity_conflicts_total{ingress}` | Operation-key or inbox-payload identity conflicts, with no new financial outcome. |
| `wager_processing_duration_seconds{ingress}` | Histogram of shared use-case duration, including command validation, database wait, commit and failures. |
| `wager_database_conflicts_total{ingress,category}` | Selected PostgreSQL failures, grouped into a fixed category set. |
| `wallet_opening_transactions_total` | Observed committed internal OPENING transactions from positive wallet creation; zero opening/duplicate creation do not increment it. |

Ingress is `http`, `sqs` or `reference`. Attempt outcomes are `processed`, `rejected`, `pending`, `replay`, `conflict`, `invalid`, `unavailable` or `error` (the latter includes other failures such as a missing wallet). Status labels use the domain status enum. Labels and zero-valued series are fixed and bounded.

Duration buckets are 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5 and 10 seconds, plus +Inf. Buckets are cumulative, with `_sum`/`_count`. This is processing duration, not time spent waiting in SQS, the 15-minute reference wait or outbound publication time. Auth failures, HTTP body-pipe validation failures and malformed SQS envelopes rejected before the shared use case are excluded; middleware logs and queue-receive/DLQ counters cover those boundaries. Invalid commands that do reach the use case are measured.

Database categories: `deadlock` (40P01), `lock_unavailable` (55P03, including lock timeout/NOWAIT), `serialization` (40001) and `query_cancelled` (57014). Query cancellation is not proof that a lock timed out. Pool acquisition/connection failures remain unavailable attempts and do not falsely increment a lock category. Unknown SQLSTATE/domain codes are never exported as labels. These metrics cover the shared wager/reference database path, not every database call in the application.

All counters/histograms reset on restart and must be scraped from every process. Use rates/increases before aggregating counters. A crash after commit but before observation, or a lost commit acknowledgement, can undercount confirmed outcomes; database transaction/ledger/outbox records remain authoritative. Do not sum legacy delivery counters with shared attempt/transition counters: they measure different boundaries. Existing outbox gauges describe shared database state and should not be summed across replicas. Application DLQ-send counters still cannot count broker-managed redrives.

Example queries after configuring an authenticated scraper:

```promql
sum by (ingress, outcome) (rate(wager_processing_attempts_total[5m]))
sum by (status) (increase(wager_outcome_transitions_total[5m]))
histogram_quantile(0.95, sum by (ingress, le) (rate(wager_processing_duration_seconds_bucket[5m])))
sum by (category) (increase(wager_database_conflicts_total[5m]))
```

Unit checks cover histogram boundaries/cumulative counts, bounded SQLSTATE labels, idle polling and telemetry-failure isolation. Real PostgreSQL/LocalStack checks cover HTTP/SQS cross-ingress replay, waiting versus resolved references, rollback, connection refusal, lock timeout, deadlock and internal opening counts. The failure probes use only disposable schemas/queues.
