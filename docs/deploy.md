# Deploy

**Status:** Repo path Aligned for dual-tier `deploy.yml` + GHCR SHA tags + SBOM/provenance + linger script (S10 minus Trivy). Host still needs `secrets/secrets.env` provisioned before the first deploy succeeds.

## Workflows

| Workflow | When | Role |
| --- | --- | --- |
| `.github/workflows/ci.yml` | PR + push | Verify: gitleaks, package-age, `npm ci`, audit, biome, typecheck, build, test |
| `.github/workflows/deploy.yml` | push `main` / `development` | Build+push GHCR (SHA; `:latest` on main only) with SBOM/provenance; SSH Podman deploy + linger |

Trivy image scan is deferred (see TODO).

## Data mount layout

```text
/data/                    # ATELIER_DATA_DIR (host ~/atelier-app/data)
  canonical.git/          # bare repo (hooks/pre-receive installed on boot)
  worktree/               # gate checkout
  idempotency/            # durable Idempotency-Key records
  secrets/api-keys        # optional ATELIER_API_KEYS_FILE
```

Host runtime:

```text
~/atelier-app/
  data/           # bind-mounted writable → /data
  logs/           # bind-mounted writable
  secrets/
    secrets.env   # --env-file; never committed; mode 0600
```

Provision `secrets/secrets.env` on the host before the first Actions deploy. The deploy job fails if the file is missing.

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

## Local Podman (this host)

Mirrors `deploy.yml` without SSH/GHCR push:

```bash
# once: mkdir -p ~/atelier-app/{data,logs,secrets} && create secrets/secrets.env (0600)
./scripts/deploy-local-podman.sh
TARGET=main ./scripts/deploy-local-podman.sh
./scripts/deploy-local-podman.sh --skip-ci --skip-enforce   # rebuild+redeploy only
PULL_FROM_GHCR=1 GHCR_PULL_TOKEN=… ./scripts/deploy-local-podman.sh --skip-build
```

Rootless Podman: the API runs as `nodeuser` (uid/gid **1000**). Deploy runs `podman unshare chown -R 1000:1000` on `data/` and `logs/` so the bind mounts are writable inside the container.

## Host checklist (first deploy)

1. Create `~/atelier-app/{data,logs,secrets}` and `secrets/secrets.env` (0600) with runtime secrets.
2. Ensure Actions secrets: `SSH_HOST_*`, `SSH_USER_*`, `SSH_PRIVATE_KEY_*`, `SSH_KNOWN_HOSTS_*`, `GHCR_PULL_TOKEN`.
3. Push to `development` or `main` (or `workflow_dispatch`), or run `./scripts/deploy-local-podman.sh`.
4. Confirm linger: `loginctl show-user <deploy-user> -p Linger` → `Linger=yes`.

## Break-glass CLI

```bash
NODE_ENV=development ATELIER_BREAKGLASS_KEY=... ATELIER_DATA_DIR=./data \
  npm run breakglass -- clear-owner --id <id>
```
