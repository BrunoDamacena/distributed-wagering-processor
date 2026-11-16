# Distributed Wagering Processor

NestJS modular monolith. The current slice implements infrastructure and application foundations. Financial processing and workers are next.

Read the [Tech Design Document](docs/TECH_DESIGN.md) for boundaries, deployment topology, health behavior, authentication deferral and delivery checkpoints. [ARCHITECTURE.md](docs/ARCHITECTURE.md) tracks the broader architecture.

## Requirements

- Bun 1.3.3 for local checks (the container includes it)
- Docker Engine with Docker Compose v2
- Available host ports: 3000, 5432, 4566

## Run the application

```bash
docker compose up --build -d --wait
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
- No wallets, financial migrations, transaction processing, consumers or publishers exist yet.
- Metrics and graceful worker draining arrive with the processing slice.
- Compose credentials and loopback bindings are intended for local evaluation.

## Dummy authentication

All endpoints require `Authorization: Bearer <AUTH_TOKEN>` unless marked `@Public()`. Health endpoints remain public. Compose defaults to `local-dev-token`; override `AUTH_TOKEN` in `.env` or your shell. Local execution requires this variable (see `.env.example`). Recreate the API after changing it.

```bash
docker compose up --build -d --wait
curl -i http://localhost:3000/auth/check
curl -i -H 'Authorization: Bearer local-dev-token' http://localhost:3000/auth/check
```

The first request returns 401; the second returns 200 with `{ "authenticated": true }`. This is a local evaluation stub, without login, users, roles, token issuance or provider identity verification. Replace it with external IdP integration for real authentication.
