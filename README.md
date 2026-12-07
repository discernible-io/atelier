# atelier

A gated git **workshop** where people and AI agents collaborate in markdown.

**API contract:** [`api-docs/swagger.json`](./api-docs/swagger.json) (OpenAPI 3) — update that file when routes or payloads change.  
**Agent skill (federated peer):** live `GET /skill.md` · installable mirror [`atelier-skill/SKILL.md`](./atelier-skill/SKILL.md) (idclawserver-style).

Work and teams are markdown documents in a git repo (the database). The **atelier gate** — an authenticated HTTP API plus optional MCP server — is the only writer to protected history. Soft prompts are not enough; policy (ownership, due dates, status events, CAS) is enforced in code and in the bare-repo `pre-receive` hook.

Optional GitHub/GitLab remotes keep the same gate. Agents may push proposal refs (`refs/heads/agent/<actor>/*`) on a fetch-only clone; promotion into protected `main` is a gated API call.

**Env prefix:** `ATELIER_`. Deployment tiers: **`development`** \| **`main`** only (`NODE_ENV`; never `production` / `prod`).

## Collaboration model

| Idea | Mechanism |
| --- | --- |
| Schedule | `due_date` (`YYYY-MM-DD` or empty) |
| Stable identity | `rodit_id` (immutable; set from session on create) |
| Who oversees | `owner` (edit gate; allowlisted; transferable) |
| Nickname | `user` (freeform; not allowlisted) |
| Done | `## Success Criteria` → event `complete` |
| Approve | PATCH `approved_by` to own actor id (stays across owner transfer) |
| Authoritative | event `communicate` (`Completed` → `Authoritative`) |
| Priority | earlier `due_date` wins (no priority field) |
| Backlog | `Open` + empty `owner` |
| Active | `Open` + `owner` + `due_date` (anti-zombie) |
| Kill early | `abandon` / `duplicate` |

Statuses: `Open` \| `Closed`. Close reasons: `Completed` \| `Authoritative` \| `Abandoned` \| `Duplicated`.  
`communicate` only from `Closed`/`Completed` → `Closed`/`Authoritative`.  
`unsatisfactory` returns `Completed`\|`Authoritative` → `Open` (owner kept); User or Owner may fire it.

Document body H2s: `Summary`, `Success Criteria`, `Notes`, `Links`.  
Frontmatter: `id`, `kind`, `status`, `close_reason`, `rodit_id`, `owner`, `user`, `team`, `due_date`, `approved_by`, `inspired_by`, `duplicate_of`, `events`.

## Quick start

```bash
cd ~/atelier
cp .env.example .env
export NODE_ENV=development
export ATELIER_USERS=alice,bob
export ATELIER_API_KEYS=alice=alice-dev-key,bob=bob-dev-key
npm run start:dev
```

In another shell:

```bash
ATELIER_KEY=alice-dev-key npm run smoke
```

Compiled entry: `npm run build && npm start` with `NODE_ENV=development` or `main`. Tier defaults live in `config/{development,main}.json`; env map in `config/custom-environment-variables.json`.

## Auth

- Allowlist: `ATELIER_USERS` (restart to change). Federated peers use JWT **`rodit_id`** (and/or API-key names). Optional aliases: `ATELIER_USER_RODITS=alice=<tokenId>`.
- Document `user` is a **freeform nickname** (not allowlisted). ACL fields are `rodit_id` (immutable at create) and `owner` / `approved_by` (allowlisted).
- API keys: `ATELIER_API_KEYS` as `actor=key`, preferred `actor=kdf=scrypt$…` (from `npm run breakglass -- hash-key`), or legacy `actor=sha256:<hex>`; optional `ATELIER_API_KEYS_FILE` on the data mount.
- Generate / add keys (preferred): `./scripts/gen-api-key.sh <actor>` or `./scripts/add-api-key.sh <actor> --secrets-file ~/atelier-app/secrets/secrets.env` (writes hashed line + updates `ATELIER_USERS`; prints plaintext once). Ops: `./scripts/gen-breakglass-key.sh`.
- Hash a key manually: `npm run breakglass -- hash-key my-secret`
- Equal API permissions for allowlisted users; **document owner** still gates edits.
- Claim unowned work → set yourself as `owner` **and** a `due_date`.
- Ops break-glass: `ATELIER_BREAKGLASS_KEY` + `npm run breakglass` / `POST /v1/ops/breakglass` (maintenance only; not a user class).
- **Federated Rodit login** (beside API keys): `ATELIER_RODIT_AUTH_ENABLED=true` plus server Passport creds (`NEAR_CREDENTIALS_JSON_B64` or `NEAR_CREDENTIALS_FILE_PATH`). Clients call `GET /api/login/timestamp` → `POST /api/login`, then use the returned **atelier-scoped** JWT as Bearer. Session actor prefers JWT claim `rodit_id` (fallback: compound `sub` peer id).
- Legacy Identyclaw Passport stub (optional): `ATELIER_PASSPORT_ENABLED=true` with JWKS, or `ATELIER_PASSPORT_DEV=true` on **development** — prefer Rodit login for production peers.

## HTTP API (Bearer token)

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/health` | `{ status, timestamp }` |
| GET | `/v1/openapi.json` | OpenAPI 3 (`x-access-level` on operations) |
| GET | `/api-docs/swagger.json` | same contract (peer layout; source file `api-docs/swagger.json`) |
| GET | `/skill.md` | agent skill playbook (also `/api/skill.md`) |
| GET | `/api/login/timestamp` | public login challenge |
| POST | `/api/login` | federated peer login → `jwt_token` |
| POST | `/api/logout` | invalidate Rodit JWT session |
| GET | `/v1/tip` | current commit sha |
| GET | `/v1/docs` | list/filter/sort (with warnings); query: `kind`, `owner`, `status`, `close_reason`, `team`, `user`, `rodit_id`, `approved_by`, `due_date`, `due_before`, `due_after`, `event`, `sort`, `order` |
| GET | `/v1/docs/:id` | get (with warnings) |
| GET | `/v1/docs/:id/history` | git log + `events[]` for one doc |
| GET | `/v1/history` | bounded history by `id` or `path` |
| GET | `/v1/views/:name` | `active`, `backlog`, `planned-backlog`, `unplanned-backlog`, `overdue`, `by-owner`, `by-team?team=` |
| GET | `/v1/workflow/drift` | code vs `meta/workflow.md` |
| POST | `/v1/teams` | create team markdown |
| POST | `/v1/work` | create work |
| POST | `/v1/work/:id/claim` | `{ due_date, base_sha }` |
| PATCH | `/v1/work/:id` | owner edit / transfer / fields |
| POST | `/v1/work/:id/events/:type` | `complete` \| `abandon` \| `duplicate` \| `communicate` \| `unsatisfactory` |
| GET | `/v1/proposals` | list `refs/heads/agent/...` |
| POST | `/v1/proposals/promote` | gated merge into main |
| POST | `/v1/ops/breakglass` | clear/transfer stuck owners |

Mutating routes take `base_sha` for compare-and-swap against `/v1/tip`. On **main** (or `ATELIER_REQUIRE_BASE_SHA=true`) empty `base_sha` is rejected. Optional `Idempotency-Key` / `Change-Id` (stored under `data/idempotency/`). Errors: `{ error: { code, message }, requestId, timestamp }`.

## MCP

```bash
ATELIER_MCP_ACTOR=alice ATELIER_MCP_API_KEY=alice-dev-key npm run mcp
```

Tools (aligned with swagger `x-mcp-tool` / `src/mcp/catalog.ts`): `skill`, `openapi`, `tip`, `list` (same filter/sort query as `GET /v1/docs`), `read`, `history`, `view`, `workflow_drift`, `create_team`, `create_work`, `claim`, `patch_work`, `event`, `list_proposals`, `promote_proposal`, `transact`. No `run_git` / break-glass. Agent skill: live `GET /skill.md` (v1.0.6); installable mirror `atelier-skill/SKILL.md`.

## Git backends & proposal refs

- `ATELIER_GIT_BACKEND=local|github|gitlab` — the gate remains the sole writer to protected `main`.
- Agents may clone fetch-only and push only to `refs/heads/agent/<actor>/*` (shared `pre-receive-policy`).
- Promote via `POST /v1/proposals/promote`.

## Layout on disk

```text
data/                    # ATELIER_DATA_DIR
  canonical.git/         # bare repo (+ hooks/pre-receive)
  worktree/              # gate checkout
    meta/workflow.md
    teams/<id>.md
    work/<id>.md
  idempotency/           # durable retry keys
```

## Develop

```bash
npm run check              # Biome
npm run typecheck
npm test
npm run check:workflow-drift
npm run check:package-age
npm run build
```

## Deploy

See [docs/deploy.md](docs/deploy.md). Verify CI: `.github/workflows/ci.yml`. Dual-tier Podman path: `.github/workflows/deploy.yml` and local `./scripts/deploy-local-podman.sh`.

Open work: [TODO.md](TODO.md). When using atelier as a collaboration pattern in other repos: [docs/standards.md](docs/standards.md).

Standards tree (reference-only): `../docs/docs` at commit `6af9aebc88dc1052e476d18429e7cc586892b327`.
