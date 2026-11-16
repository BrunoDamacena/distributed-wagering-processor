# Distributed Wagering Processor

NestJS modular monolith. The current slice implements infrastructure and application foundations. Financial processing and workers are next.

Read the [Tech Design Document](docs/TECH_DESIGN.md) for boundaries, deployment topology, health behavior, authentication deferral and delivery checkpoints. [ARCHITECTURE.md](ARCHITECTURE.md) tracks the broader architecture.

## Requirements

- Bun 1.3.3 (also pinned in the Dockerfile)
- Docker Engine with Docker Compose v2
- Available host ports: 3000, 5432, 4566

## Local development

```bash
cp .env.example .env
bun install --frozen-lockfile
bun run infra:up
bun start
```

For source changes, run `bun run build:watch` in one terminal and `bun run start:dev` in another. The compiler emits Nest decorator metadata; the runtime watches the emitted JavaScript.

Dependencies run in Docker; the app runs locally. LocalStack automatically provisions the request FIFO, its DLQ, and the integration event FIFO. PostgreSQL data persists in a named volume; emulator queues are recreated when LocalStack is replaced.

## Run everything in Docker

```bash
docker compose --profile app up --build -d --wait
```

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

- Authentication is explicitly deferred. `AuthModule` exposes a no-op guard and a provider identity port for external IdP integration; no identity is verified yet.
- No wallets, financial migrations, transaction processing, consumers or publishers exist yet.
- Metrics and graceful worker draining arrive with the processing slice.
- Compose credentials and loopback bindings are intended for local evaluation.
