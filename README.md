# Distributed Wagering Processor

A backend service that moves money for game bets and keeps it correct when requests are duplicated, arrive out of order, race each other, or the process dies halfway.

Game providers submit `BET`, `WIN`, `LOSS`, `REFUND` and `ROLLBACK` operations over HTTP or SQS. Each one is applied once to a player wallet, recorded in an append-only ledger, and announced as an integration event.

**Stack:** TypeScript, NestJS 12, Bun, PostgreSQL 17, MikroORM, Amazon SQS FIFO (LocalStack), Zod, Docker Compose.

## Architecture

```mermaid
flowchart LR
    provider([Game provider])
    subgraph app [NestJS modular monolith]
        http[HTTP API]
        consumer[SQS consumer]
        retry[Reference retry worker]
        core[Wager processing]
        publisher[Outbox publisher]
    end
    db[(PostgreSQL)]
    requests[[Request queue]]
    dlq[[Dead-letter queue]]
    events[[Event queue]]

    provider --> http --> core
    provider --> requests --> consumer --> core
    consumer -. permanent failure .-> dlq
    retry --> core
    core -- one transaction --> db
    db --> publisher --> events
```

## Design highlights

| Problem | Approach |
| --- | --- |
| The same request arrives twice | Unique idempotency key and provider/external ID, plus a payload hash. A replay returns the stored result; a changed payload is a conflict. |
| Concurrent operations on one wallet | Pessimistic row lock on the wallet. Other wallets proceed in parallel. |
| Money precision | Immutable decimal `Money` type, `numeric` columns, decimal strings on the wire. |
| Bugs or manual SQL corrupting history | Constraints and deferred triggers reject unbalanced, orphaned or rewritten financial rows. |
| Publishing events reliably | Transactional outbox, leased with `FOR UPDATE SKIP LOCKED`, ordered per wallet. |
| Redelivered queue messages | Persistent inbox committed in the same transaction as the money movement. |
| A refund arrives before its bet | Stored as `PENDING_REFERENCE` and retried with durable backoff for 15 minutes. |

The reasoning and trade-offs are in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Quickstart

Requires Docker with Compose v2 and free ports 3000, 5432 and 4566.

```bash
docker compose up --build -d --wait
docker compose exec api bun run db:migration:up
```

Migrations are an explicit step and never run on startup. The workers log failures until the schema exists.

Create a wallet, then place a bet using the `id` it returns:

```bash
curl -X POST http://localhost:3000/wallets \
  -H 'Authorization: Bearer local-dev-token' \
  -H 'Content-Type: application/json' \
  -d '{"playerId":"0192f28f-5dc0-7d58-bdb2-814ad6a0f4a1","initialBalance":{"amount":"1000.00","currency":"BRL"}}'

curl -X POST http://localhost:3000/wagering/transactions \
  -H 'Authorization: Bearer local-dev-token' \
  -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: example-bet-1' \
  -d '{"providerId":"provider-a","externalTransactionId":"bet-1","walletId":"<wallet-id>","playerId":"0192f28f-5dc0-7d58-bdb2-814ad6a0f4a1","roundId":"round-1","gameId":"game-1","kind":"BET","money":{"amount":"25.00","currency":"BRL"}}'
```

Send the second request again: the response has `"idempotentReplay": true` and the wallet is debited only once.

Stop everything with `docker compose down`. Add `-v` to delete the database too.

## API

| Method and path | Purpose |
| --- | --- |
| `POST /wallets` | Create a wallet |
| `GET /wallets/:walletId` | Current balance and version |
| `GET /wallets/:walletId/ledger` | Ledger, cursor-paginated |
| `POST /wallets/:walletId/reconciliation` | Compare the stored balance with the ledger |
| `POST /wagering/transactions` | Submit an operation (needs `Idempotency-Key`) |
| `GET /wagering/transactions/:transactionId` | Look up by ID |
| `GET /providers/:providerId/wagering/transactions/:externalTransactionId` | Look up by provider reference |
| `GET /health/live`, `GET /health/ready` | Liveness and readiness (public) |
| `GET /metrics` | Prometheus metrics |

Request formats, status codes, the SQS message contract and metrics are in [docs/API.md](docs/API.md).

## Testing

With [Bun](https://bun.sh) 1.3.3:

```bash
bun install --frozen-lockfile
bun run build
bun run lint
bun run test
docker compose up -d --wait postgres localstack
DATABASE_URL=postgresql://wagering:wagering@localhost:5432/wagering \
AWS_ACCESS_KEY_ID=test AWS_SECRET_ACCESS_KEY=test \
  bun run test:integration
```

The integration suite runs against real PostgreSQL and LocalStack in disposable schemas and queues. It covers concurrent reversals, lock timeouts and deadlocks, independent publisher processes, and processes killed before and after sending an event. CI runs all of the above on pull requests and pushes to `main`.

## Project layout

```text
src/wagering    operation rules, HTTP API, reference retry
src/wallets     wallets, ledger, reconciliation
src/messaging   SQS consumer, inbox, outbox publisher
src/database    persistence mapping and migrations
test            unit and contract tests
integration     PostgreSQL and LocalStack tests
```

## Scope

This is a portfolio project, not a production deployment.

- **Authentication is a placeholder.** A single shared bearer token protects the API. There are no users, roles or provider identity checks; a real deployment would verify providers through an identity provider or signed requests.
- **One currency.** Only BRL is accepted.
- **No downstream consumer.** Delivery of events is at least once, so subscribers must deduplicate by `eventId`.
- **Local credentials only.** Compose uses development passwords, binds to loopback and runs the application as the table owner.

## License

[MIT](LICENSE)
