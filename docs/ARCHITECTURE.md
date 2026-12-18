# Architecture

## Goals

A wallet balance must always equal the sum of its ledger, no operation may move money twice, and every committed change must eventually be announced. These hold under retries, concurrent requests, several application instances and process crashes.

PostgreSQL is the only source of truth. SQS is transport: nothing correct depends on it delivering once or in order.

## Modules

One deployable NestJS application, split by responsibility.

| Module | Responsibility |
| --- | --- |
| `wagering` | Operation rules, HTTP API, pending-reference retry |
| `wallets` | Wallet creation, queries, ledger, reconciliation |
| `messaging` | SQS consumer, inbox, outbox publisher |
| `database` | ORM mapping, domain mappers, migrations |
| `health`, `observability`, `auth` | Probes, metrics and logs, bearer guard |

Domain classes (`Money`, `Wallet`, `WagerTransaction`) depend on neither NestJS nor the ORM. Application services talk to storage and queues through interfaces, so HTTP, SQS and the retry worker run the same financial rules.

Replicas need no coordination beyond the database: every worker claims work with row locks. Each process runs the HTTP API and, unless disabled by `SQS_CONSUMER_ENABLED`, `OUTBOX_PUBLISHER_ENABLED` or `REFERENCE_RETRY_ENABLED`, the workers.

## Processing one operation

Everything below happens in a single database transaction:

1. Lock the wallet row (`SELECT ... FOR UPDATE`).
2. For SQS deliveries, record the message in the inbox.
3. Look for an existing operation with the same idempotency key or provider and external ID. If found, return its stored result or report a conflict.
4. Insert the operation, apply the rules, then update the wallet and append a ledger entry.
5. Insert the integration events into the outbox.
6. Commit.

No network call happens inside the transaction. A response or SQS acknowledgement is sent only after the commit, so a crash at any point leaves either nothing or the complete result, and a retry is safe.

## Operation rules

| Kind | Balance effect | Reference |
| --- | --- | --- |
| `BET` | Debit | Not allowed |
| `WIN` | Credit | Optional, must be a `BET` |
| `LOSS` | None | Not allowed |
| `REFUND` | Credit | Required, a `BET` of the same amount |
| `ROLLBACK` | Opposite of the referenced entry | Required, a `BET`, `WIN` or `REFUND` of the same amount |

A reference must match provider, wallet, player, currency and round. Each operation can be refunded once and rolled back once; a partial unique index enforces this even between concurrent requests.

An internal `OPENING` operation records a wallet's initial balance, so the ledger explains every cent from the start.

```mermaid
stateDiagram-v2
    [*] --> PENDING
    PENDING --> PROCESSED
    PENDING --> REJECTED
    PENDING --> PENDING_REFERENCE: reference missing or unfinished
    PENDING_REFERENCE --> PROCESSED
    PENDING_REFERENCE --> REJECTED: invalid or expired
```

Terminal operations are immutable. A business rejection is a stored outcome, not an error, so replaying it returns the same answer.

## The database as a second line of defence

The domain model validates operations, and the schema validates them again:

- A `money_amount` domain rejects negative, non-finite, over-scale and out-of-range values.
- Unique constraints cover wallet ownership, operation identity, ledger versions and event identity.
- Triggers forbid deleting financial rows and rewriting the ledger, terminal operations or event payloads.
- Deferred constraint triggers check at commit that wallet, ledger, operation and events agree.

The cost is real: rules exist in two places, migrations are hand-written SQL, and ORM schema generation cannot be used on these tables. For money, catching an application bug or a careless manual `UPDATE` is worth it. These protections assume the application role does not own the tables, which the local Compose setup does not enforce.

## Concurrency

Pessimistic locking per wallet was chosen over optimistic retries: conflicting operations on one wallet queue briefly instead of failing and redoing work, and unrelated wallets are unaffected. All financial paths lock the wallet first, which keeps lock ordering consistent. Statement and connection timeouts are 1.5 seconds, so contention surfaces as a retryable `503`. The idempotency key makes that retry safe.

## Messaging

### Inbound

Deduplication does not rely on the SQS five-minute window. The inbox is keyed by consumer and `messageId` and commits with the money movement. Visibility is extended while a message is being processed. Transient database failures back off for up to five deliveries; every other error goes straight to the dead-letter queue.

### Outbound

The publisher claims one due event in a short transaction, giving it a token and a 30-second lease, then sends it outside any transaction. Only the holder of a current lease can mark it published. A wallet's oldest unpublished event blocks its later ones, preserving per-wallet order without stalling other wallets.

Delivery is at least once. A crash between the send and the database update resends the same `eventId`, and subscribers must deduplicate on it.

## Out-of-order references

A `REFUND` or `ROLLBACK` may arrive before the operation it refers to. It is stored as `PENDING_REFERENCE` with no balance effect, and a worker retries it with delays growing from 1 to 60 seconds. After 15 minutes it is rejected as `REFERENCE_EXPIRED`. The schedule lives on the row, so restarts lose nothing.

Because the retry involves no external I/O, it needs no lease: the row lock is enough, and a dead process releases it automatically.

## Trade-offs and next steps

- **Modular monolith.** One transaction can span wallet, ledger and outbox. Splitting these into services would require sagas for no present benefit.
- **Polling.** Workers poll PostgreSQL every second. Simple and durable, at the cost of up to a second of added latency.
- **Retention.** Events, inbox rows and history are kept forever. Production would archive or partition them.
- **Single currency.** Columns carry a currency, but only BRL is accepted.
- **Authentication.** A shared token stands in for real provider authentication.
- **Metrics.** Counters are per process and must be aggregated by the scraper. There is no tracing or alerting.
