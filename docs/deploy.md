# Deploy

**Status:** Partial vs [`cicd-deployment-standard`](../../docs/docs/cicd-deployment-standard.md) until a dual-tier `deploy.yml` + rootless Podman path is adopted on a host (S10). Image shape and CI gates for verify are in place.

## Data mount layout

```text
/data/                    # ATELIER_DATA_DIR (host ~/atelier-app/data)
  canonical.git/          # bare repo (hooks/pre-receive installed on boot)
  worktree/               # gate checkout
  idempotency/            # durable Idempotency-Key records
  secrets/api-keys        # optional ATELIER_API_KEYS_FILE
```

Host runtime (when Podman deploy lands):

```text
~/atelier-app/
  data/           # bind-mounted writable
  logs/           # bind-mounted writable
  secrets/
    secrets.env   # --env-file; never committed
```

## Environment

| Variable | Purpose |
| --- | --- |
| `NODE_ENV` | **development** \| **main** only |
| `ATELIER_USERS` | Allowlisted actor ids |
| `ATELIER_API_KEYS` | `actor=key` or `actor=sha256:<hex>` |
| `ATELIER_API_KEYS_FILE` | Secrets file on the data mount |
| `ATELIER_BREAKGLASS_KEY` | Ops maintenance (not a user class) |
| `ATELIER_REQUIRE_BASE_SHA` | Default `true` on **main**; empty skip on **development** only |
| `ATELIER_GIT_BACKEND` | `local` \| `github` \| `gitlab` |
| `ATELIER_PASSPORT_*` | Identyclaw Passport beside API keys |
| `LOG_LEVEL` | `error` \| `warn` \| `info` \| `debug` |

Non-secret tier defaults: `config/development.json`, `config/main.json`. Env map: `config/custom-environment-variables.json`.

## Container

```bash
docker build -t atelier .
docker run --rm -p 8787:8787 \
  -e NODE_ENV=main \
  -e ATELIER_USERS=alice,bob \
  -e ATELIER_API_KEYS=alice=sha256:... \
  -v atelier-data:/data \
  atelier
```

Runtime image: digest-pinned `node:22.23.4-alpine`, multi-stage, npm stripped, `CMD ["node","dist/index.js"]`, `NODE_ENV=main`.

Healthcheck hits `GET /health` → `{ status, timestamp }`.

## Still open for full cicd alignment (S10)

- `.github/workflows/deploy.yml` with development/main SSH + GHCR SHA tags
- SBOM + provenance + Trivy on image push
- `scripts/ensure-podman-linger.sh` and host TLS sidecar
- Minimum package-age gate before `npm ci` on deploy

## Break-glass CLI

```bash
NODE_ENV=development ATELIER_BREAKGLASS_KEY=... ATELIER_DATA_DIR=./data \
  npm run breakglass -- clear-owner --id <id>
```
