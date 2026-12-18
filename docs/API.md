# API and operations reference

All endpoints require `Authorization: Bearer <AUTH_TOKEN>` except the health checks. Compose defaults the token to `local-dev-token`. Every response carries `X-Correlation-Id`; send that header to choose your own.

Money is always `{ "amount": "25.00", "currency": "BRL" }`. Amounts are decimal strings with up to 18 integer digits and 2 decimal places. Unknown fields are rejected.

## Wallets

### `POST /wallets`

```json
{ "playerId": "<uuid>", "initialBalance": { "amount": "1000.00", "currency": "BRL" } }
```

`201` returns `{ id, playerId, balance, version }`. A player has one wallet per currency; a second attempt returns `409`.

### `GET /wallets/:walletId`

Returns `{ id, playerId, balance, version }`.

### `GET /wallets/:walletId/ledger`

Query parameters: `limit` (1 to 100, default 50) and `cursor`. Returns `{ walletId, items, nextCursor }`, ordered by `walletVersion`. Each item has `id`, `transactionId`, `walletVersion`, `direction`, `money`, `balanceBefore`, `balanceAfter` and `createdAt`. The cursor is opaque and bound to its wallet; `null` means there were no further entries.

### `POST /wallets/:walletId/reconciliation`

Compares the stored balance with the sum of the ledger from a single snapshot, without locking the wallet. Returns `storedBalance`, `calculatedBalance`, `difference`, `checkedEntries`, `consistent` and `checkedAt`. A mismatch is reported and counted, never repaired.

## Wager operations

### `POST /wagering/transactions`

Requires an `Idempotency-Key` header.

```json
{
  "providerId": "provider-a",
  "externalTransactionId": "bet-1",
  "walletId": "<uuid>",
  "playerId": "<uuid>",
  "roundId": "round-1",
  "gameId": "game-1",
  "kind": "BET",
  "money": { "amount": "25.00", "currency": "BRL" }
}
```

`kind` is `BET`, `WIN`, `LOSS`, `REFUND` or `ROLLBACK`. `referenceExternalTransactionId` is required for `REFUND` and `ROLLBACK` and optional for `WIN`.

| Status | Meaning |
| --- | --- |
| `200` | Processed |
| `202` | Waiting for its reference (`PENDING_REFERENCE`) |
| `422` | Rejected by a business rule; see `failureCode` |
| `400` | Invalid request or missing idempotency key |
| `404` | Wallet not found |
| `409` | Key or external ID reused with a different operation |
| `503` | Temporarily unavailable; retry with the same key |

Successful and rejected responses include `transactionId`, `status`, `balance`, `walletVersion` and `idempotentReplay`.

### Lookups

`GET /wagering/transactions/:transactionId` and `GET /providers/:providerId/wagering/transactions/:externalTransactionId` return the stored operation, its outcome and timestamps, or `404`.

## SQS requests

Send to `wager-transactions.fifo` with the wallet ID as `MessageGroupId` and any unique `MessageDeduplicationId`.

```json
{
  "messageId": "example-message-1",
  "type": "WagerTransactionRequested",
  "occurredAt": "2026-11-17T12:00:00Z",
  "correlationId": "sqs-example",
  "data": {
    "providerId": "provider-a",
    "externalTransactionId": "sqs-bet-1",
    "idempotencyKey": "provider-a:sqs-bet-1",
    "walletId": "<uuid>",
    "playerId": "<uuid>",
    "roundId": "round-1",
    "gameId": "game-1",
    "kind": "BET",
    "money": { "amount": "25.00", "currency": "BRL" }
  }
}
```

`messageId` is the inbox identity. `correlationId` is optional.

```bash
docker compose exec localstack awslocal sqs get-queue-url --queue-name wager-transactions.fifo
docker compose exec localstack awslocal sqs send-message \
  --queue-url '<queue-url>' \
  --message-group-id '<wallet-id>' \
  --message-deduplication-id 'delivery-1' \
  --message-body '<the JSON above>'
```

Business rejections and pending references are acknowledged like successes. Infrastructure errors are retried, and a message still failing at its fifth delivery goes to `wager-transactions-dlq.fifo`. Any other error goes there immediately, including an invalid message, wrong group ID, unknown wallet or identity conflict.

## Events

Published to `wager-events.fifo`, grouped by wallet and deduplicated by `eventId`:

- `WagerTransactionProcessed`
- `WagerTransactionRejected`
- `WagerTransactionPendingReference`
- `WalletBalanceChanged`

## Health

`GET /health/live` does not check dependencies. `GET /health/ready` returns `503` unless PostgreSQL and all three queues are reachable.

## Metrics

`GET /metrics` returns Prometheus text. Counters are per process and reset on restart.

| Prefix or name | Measures |
| --- | --- |
| `wager_processing_attempts_total`, `wager_processing_duration_seconds` | Shared processing by ingress (`http`, `sqs`, `reference`) |
| `wager_outcome_transitions_total`, `wager_duplicates_total`, `wager_identity_conflicts_total` | Outcomes and replays |
| `wager_database_conflicts_total` | Deadlocks, lock timeouts, serialization failures, cancelled queries |
| `sqs_requests_*` | Deliveries, retries, dead-letter sends |
| `outbox_*` | Publications and retries, plus backlog size and age |
| `reference_retry_*` | Retry attempts and outcomes |
| `wallet_reconciliation_*` | Checks and discrepancies |

`outbox_pending_events` and `outbox_oldest_pending_age_seconds` describe the shared database, so do not sum them across replicas.

## Configuration

See [.env.example](../.env.example) for every variable.

## Migrations

```bash
docker compose exec api bun run db:migration:pending
docker compose exec api bun run db:migration:up
docker compose exec api bun run db:migration:list
```

Run them once, before starting replicas that depend on the new schema. To create one locally, run `bun run build && bun run db:migration:create`, write both `up` and `down` SQL, and rebuild. Do not apply ORM-generated schema diffs to these tables: constraints and triggers are hand-written.

`db:migration:down` can remove data, and it fails on purpose if rolling back would require rewriting financial history.
