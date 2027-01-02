# Deploy

**Status:** Dual-tier `deploy.yml` + GHCR SHA tags + SBOM/provenance + linger + **nginx TLS sidecar** (S10 minus Trivy). Host needs `secrets/secrets.env` and LE PEMs under `certs/` before deploy succeeds.

## Topology

```text
Internet → host :8787 (nginx TLS, server_name from DOMAIN; default domain-not-set.example.com)
         → pod-local atelier-container:8080 (Node API)
```

Only nginx is published. The API listens on **8080** inside the pod (`ATELIER_PORT`).

### Multi-replica note

The gate keeps a tip-scoped in-memory piece inventory and syncs the worktree to the shared SoT (bare `HEAD` / forge `origin`) only when behind. **Each API process must use a distinct `ATELIER_GIT_WORKTREE`**; sharing one worktree across processes is unsafe. Shared `canonical.git` (or forge origin) remains the source of truth. Mutating paths (`syncAndCheck` / `writeFiles` / promote / reconcile) take a cross-process file lock at `<data>/.atelier-store.lock` (beside `canonical.git`) so concurrent writers serialize instead of interleaving worktree commits. Prefer a **single writer** pod; multi-replica is for HA read/failover with that lock, not for parallel throughput. The default single-pod layout (`/data/worktree` + `/data/canonical.git`) needs no change.

## Workflows

| Workflow | When | Role |
| --- | --- | --- |
| `.github/workflows/deploy.yml` | push `main` / `development` | gitleaks, package-age, `npm ci`, audit, biome, typecheck, build, test, workflow drift; build+push API + nginx GHCR images (SHA; `:latest` on main); SSH Podman deploy + linger; advisory health + `deploy-api-suite` |

Trivy image scan is deferred (out of scope for current compliance pass).

Post-deploy constitution suite (outcomes `passed` / `not-passed`):

```bash
ATELIER_URL=https://your.domain:8787 ATELIER_KEY=… npm run deploy:api-suite
```

## Data mount layout

```text
/data/                    # ATELIER_DATA_DIR (host $APP_DIR/data, default <repo>/../atelier-app/data)
  canonical.git/          # bare repo (hooks/pre-receive installed on boot)
  worktree/               # gate checkout
  idempotency/            # durable Idempotency-Key records
  near-rpc-budgets.json   # NEAR RPC spend counters when Rodit auth is on
  secrets/api-keys        # optional ATELIER_API_KEYS_FILE
```

Host runtime (default: sibling `<repo>/../atelier-app`, overridable with `APP_DIR`):

```text
../atelier-app/   # or ~/atelier-app when APP_DIR=~/atelier-app
  config/         # {development,main}.json tier defaults → bind-mounted /app/config (ro; mode 755 — API uid 1000 must read)
  certs/          # fullchain.pem, privkey.pem (nginx uid 101; mode 711)
  data/           # bind-mounted writable → /data (API uid 1000)
  backups/        # host-local canonical.git mirrors (./scripts/backup-canonical-git.sh)
  logs/           # API logs + logs/nginx/
  nginx/          # reference only (live config is in the nginx image)
  secrets/
    secrets.env   # --env-file; never committed; mode 0600
  deploy.env      # DOMAIN + optional BACKUP_* knobs (host-only; not in the API container)
```

Provision once from the product repo: `./scripts/init.sh` (or `./scripts/init-atelier-app.sh`). Replace placeholder certs and secrets before the first Actions / Podman deploy. Do not version `atelier-app` secrets, certs, or data in git.

## Environment

| Variable | Purpose |
| --- | --- |
| `NODE_ENV` | **development** \| **main** only |
| `ATELIER_PORT` | Pod-local API listen (default **8080**) |
| `ATELIER_USERS` | Allowlisted actor ids (names and/or tokenIds). **No `-` in names** — peer-card ids are `{actor}-{word}-{word}` |
| `ATELIER_USER_RODITS` | `name=tokenId` map for federated login readability (same actor-name rule) |
| `ATELIER_API_KEYS` | `actor=key`, preferred `actor=kdf=scrypt$…`, or legacy `actor=sha256:<hex>` (same actor-name rule) |
| `ATELIER_API_KEYS_FILE` | Secrets file on the data mount |

Host helpers: `./scripts/gen-api-key.sh <actor>`, `./scripts/add-api-key.sh <actor> --secrets-file ~/atelier-app/secrets/secrets.env`. Restart the API after editing secrets.
| `ATELIER_REQUIRE_BASE_SHA` | Default `true` on **main**; empty skip on **development** only |
| `ATELIER_GIT_BACKEND` | `local` \| `github` \| `gitlab` |
| `ATELIER_RODIT_AUTH_ENABLED` | `true` to enable federated `/api/login*`. **rodit-auth-be 13.0.0** (npm): `GET /api/login/timestamp` returns a single-use CSPRNG `nonce` and `POST /api/login` rejects no-nonce bodies (`400 LOGIN_NONCE_REQUIRED`). Authenticate always renews eligible JWTs and may return `New-Token`. JWT validation maps NEAR RPC failures to `503 NEAR_RPC_UNAVAILABLE`. Live owner lookup reads `rodit_token.owner_id`. Unused leftover client methods are gone; `logout_server` posts `/api/logout`. SDK clients (`login_client`, `identyclaw_ensure_session`) fetch the nonce automatically |
| `NEAR_CREDENTIALS_JSON_B64` / `NEAR_CREDENTIALS_FILE_PATH` | Server Passport for Rodit JWT minting |
| `NEAR_RPC_URL` / `NEAR_CONTRACT_ID` | Chain lookup (defaults in `config/*.json`) |
| `NEAR_RPC_CACHE_TTL` / `SESSION_VALIDATION_CACHE_TTL` | SDK cache TTLs in ms (tier JSON; deploy.yml env; mapped in `custom-environment-variables.json`) |
| `ATELIER_PASSPORT_*` | Legacy Passport JWT stub (prefer Rodit) |
| `LOG_LEVEL` | `error` \| `warn` \| `info` \| `debug` |
| `LOKI_URL` | Optional Loki push URL (Winston transport; omit for console-only) |
| `LOKI_BASIC_AUTH` | Optional Loki basic auth (host `secrets/secrets.env`) |
| `LOKI_TLS_SKIP_VERIFY` | `"true"` \| `"false"` — skip Loki TLS verify (development only) |

Non-secret tier defaults: `~/atelier-app/config/{development,main}.json` (mounted at `/app/config`; templates in `atelier/config/examples/`). Env-var map ships in the gate image and is copied into `atelier-app/config/` on init.

## Container

API image (`Dockerfile`): digest-pinned `node:22.23.4-alpine`, multi-stage, npm stripped, `EXPOSE 8080`.

Nginx image (`nginx.Dockerfile`): digest-pinned `nginx:1.31.9-alpine`, selects `nginx/nginx.${NODE_ENV}.conf`, `EXPOSE 8787`, mounts host `certs/`.

```bash
# Prefer deploy-local-podman.sh. Manual API-only (no TLS) for debugging:
docker build -t atelier .
docker run --rm -p 8080:8080 \
  -e NODE_ENV=main \
  -e ATELIER_USERS=alice,bob \
  -e ATELIER_API_KEYS=alice=kdf=scrypt\$... \
  -v atelier-data:/data \
  atelier
```

Health: `GET /health` → `{ status, timestamp }` (via nginx HTTPS on the **main** tier topology).

## Local Podman (this host)

Mirrors `deploy.yml` without SSH/GHCR push:

```bash
# once: secrets + LE certs (via ~/infra generate-cert-letsencrypt + install-certs-to-apps)
./scripts/deploy-local-podman.sh
TARGET=main ./scripts/deploy-local-podman.sh
./scripts/deploy-local-podman.sh --skip-ci --skip-enforce   # rebuild+redeploy only
PULL_FROM_GHCR=1 GHCR_PULL_TOKEN=… ./scripts/deploy-local-podman.sh --skip-build
```

Rootless Podman: API as `nodeuser` (**1000**); nginx as **101**. Deploy runs `podman unshare chown` on `data/`, `logs/`, and `certs/`.

Probe:

```bash
DOMAIN="${DOMAIN:-domain-not-set.example.com}"
curl -fsSk --resolve "${DOMAIN}:8787:127.0.0.1" \
  "https://${DOMAIN}:8787/health"
```

Set `DOMAIN` in host `$APP_DIR/deploy.env` (and nginx `server_name`) to your real hostname before TLS deploy. Actions reads repository variables `ATELIER_DOMAIN_DEVELOPMENT` and `ATELIER_DOMAIN_MAIN`.

## Host checklist (first deploy)

1. From the product clone: `./scripts/init.sh` (seeds sibling `../atelier-app/`; mode 0600 on `secrets/secrets.env`).
2. Set `DOMAIN` / nginx `server_name`, issue LE for that hostname, install PEMs into `$APP_DIR/certs/`.
3. Ensure Actions secrets: `SSH_HOST_*`, `SSH_USER_*`, `SSH_PRIVATE_KEY_*`, `GHCR_PULL_TOKEN`; set repository variables `ATELIER_DOMAIN_DEVELOPMENT` and `ATELIER_DOMAIN_MAIN`. Deploy refreshes `known_hosts` with `ssh-keyscan` against `SSH_HOST_*`.
4. Push to `development` or `main` (or `workflow_dispatch`), or run `./scripts/deploy-local-podman.sh` (defaults `APP_DIR` to `<repo>/../atelier-app`).
5. Confirm linger: `loginctl show-user <deploy-user> -p Linger` → `Linger=yes`.

## Schema 5.0.0 store migration

Before deploying 5.0.0 onto an existing `$APP_DIR/data` store, rewrite stored piece bytes to the new vocabulary. The script snapshots `canonical.git` first, defaults to dry-run, and applies only with `--yes`. Existing Closed teams stay Closed.

```bash
./scripts/migrate-schema-5.sh
./scripts/migrate-schema-5.sh --yes
# then ./scripts/deploy-local-podman.sh
```

`--yes` stops the local atelier containers if they are running, because the 4.x gate cannot read the rewritten store. Deploy 5.0.0 immediately afterwards. Rollback is `./scripts/restore-canonical-git.sh --from <pre-schema snapshot> --yes`.

## Canonical git backups

Incident copies of the bare SoT (`data/canonical.git`) live under `$APP_DIR/backups/canonical/`. The script is portable (bash + git only); retention and paths come from `$APP_DIR/deploy.env` (seeded by `init-atelier-app.sh`). No host cron/systemd unit is installed — schedule externally if you want cadence.

```bash
./scripts/backup-canonical-git.sh
./scripts/backup-canonical-git.sh --keep 14
# BACKUP_KEEP / BACKUP_DIR / BACKUP_SOURCE in ../atelier-app/deploy.env
```

