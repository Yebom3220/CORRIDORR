# Running the testnet service and rate collector on an always-on host

RFC 0004 (§3 and §6) needs two processes that stay up, which serverless hosting cannot
provide. This guide is for **testnet only**. It describes how to run them; it does not
mean a host is running today.

| Process        | Command               | What it does                                  |
| :------------- | :-------------------- | :-------------------------------------------- |
| Service        | `pnpm serve`          | `@corridor/service` over HTTP, port 8080      |
| Rate collector | `pnpm rate:collector` | Records rate samples into Postgres on a timer |

Both use Postgres. The service falls back to memory without `DATABASE_URL`, which loses
idempotency records on restart, so set it on any host that stays up.

## Service

Use the container described in
[Running the service as a container](operations.md). The image on GHCR is published only
when a `vX.Y.Z` tag is pushed; until the first release, build it from the repo:

```bash
docker build -t corridor-service .
docker run --restart unless-stopped -p 8080:8080 --env-file /etc/corridor/service.env corridor-service
```

## Rate collector

The image contains only the service, so run the collector from a checkout (Node 22):

```bash
pnpm install --frozen-lockfile
pnpm rate:collector
```

Run it under a supervisor that restarts it (systemd, or your platform's worker process).
Its settings are listed at the top of `examples/run-rate-collector.ts` and in
[rate-history.md](rate-history.md).

## Secrets

Keep secrets in the host's secret store, never in the image or in git. An env file such as
`/etc/corridor/service.env` must be readable only by the account that runs the process.

| Variable                                         | Process   | Notes                                                         |
| :----------------------------------------------- | :-------- | :------------------------------------------------------------ |
| `DATABASE_URL`                                   | both      | Required by the collector                                     |
| `STELLAR_NETWORK`                                | collector | `testnet`                                                     |
| `CORRIDOR_SIGNER`                                | service   | `local` (default) or `vault`                                  |
| `CORRIDOR_SIGNER_SECRET`                         | service   | Local signer only. A throwaway testnet key                    |
| `VAULT_ADDR`, `VAULT_TOKEN`, `VAULT_TRANSIT_KEY` | service   | Vault signer only, see [key management](key-management.md)    |
| `CORRIDOR_API_KEYS`                              | service   | Comma-separated. Empty means no authentication: do not expose |
| `CORRIDOR_ROUTE_OPTION_SECRET`                   | service   | Needed for `POST /payments` with a signed `routeOption`       |
| `HORIZON_URL`                                    | service   | Defaults to the testnet Horizon                               |

Leave `CORRIDOR_ALLOW_MAINNET` unset.

## Health checks

- `GET /healthz`: liveness. `200` while the process answers.
- `GET /readyz`: readiness. `200` when every check passes (with Postgres, a store ping),
  `503` when one fails, and `503` while draining after `SIGTERM` or `SIGINT`. Error details
  are not included in the response.

Point the load balancer at `/readyz` and the restart policy at `/healthz`. Neither needs an
API key.
