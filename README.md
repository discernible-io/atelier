# atelier

A gated git **workshop** where people and AI agents collaborate on making anything.

Work lives as markdown documents in a git repo (the database). The **atelier gate** is the only writer to protected history. Agents and users talk to it over an authenticated HTTP API and MCP. Optional GitHub/GitLab remotes keep the same gate; proposal refs allow fetch-only clones with gated promotion.

## Name

**atelier** — a shared workshop. Env prefix: `ATELIER_`.

## Model

| Idea | Mechanism |
| --- | --- |
| Schedule | `due_date` (`YYYY-MM-DD` or empty) |
| Who oversees | `owner` (edit gate) |
| Done | `## Success Criteria` → event `complete` |
| Priority | earlier `due_date` wins (no priority field) |
| Backlog | `Open` + empty `owner` |
| Active | `Open` + `owner` + `due_date` (anti-zombie) |
| Kill early | `abandon` / `duplicate` |

Statuses: `Open` \| `Closed`. Close reasons: `Completed` \| `Abandoned` \| `Duplicated`.  
`unsatisfactory` returns `Completed` → `Open` (owner kept); User or Owner may fire it.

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

For the compiled entry (`npm run build && npm start`), set `NODE_ENV=development` or `main`.

## Auth

- Users allowlisted in `ATELIER_USERS` (redeploy/restart to change).
- API keys in `ATELIER_API_KEYS` as `actor=key` or `actor=sha256:<hex>`; optional `ATELIER_API_KEYS_FILE` on the data mount.
- Hash a key: `npm run breakglass -- hash-key my-secret`
- All users have equal API permissions; **document owner** still gates edits.
- Claim: unowned work → set yourself as owner **and** a `due_date`.
- Ops break-glass: `ATELIER_BREAKGLASS_KEY` + `npm run breakglass` / `POST /v1/ops/breakglass` (maintenance only; not a user class).
- Identyclaw Passport: `ATELIER_PASSPORT_ENABLED=true` with JWKS (or `ATELIER_PASSPORT_DEV=true` on **development**).

## API (Bearer token)

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/health` | `{ status, timestamp }` |
| GET | `/v1/openapi.json` | OpenAPI 3 document |
| GET | `/v1/tip` | current commit sha |
| GET | `/v1/docs` | list (with warnings) |
| GET | `/v1/docs/:id` | get (with warnings) |
| GET | `/v1/docs/:id/history` | git log + `events[]` |
| GET | `/v1/views/:name` | `active`, `backlog`, `planned-backlog`, `unplanned-backlog`, `overdue`, `by-owner`, `by-team?team=` |
| GET | `/v1/workflow/drift` | code vs `meta/workflow.md` |
| POST | `/v1/teams` | create team markdown |
| POST | `/v1/work` | create work |
| POST | `/v1/work/:id/claim` | `{ due_date, base_sha }` |
| PATCH | `/v1/work/:id` | owner edit / transfer / fields |
| POST | `/v1/work/:id/events/:type` | `complete` \| `abandon` \| `duplicate` \| `unsatisfactory` |
| GET | `/v1/proposals` | list `refs/heads/agent/...` |
| POST | `/v1/proposals/promote` | gated merge into main |
| POST | `/v1/ops/breakglass` | clear/transfer stuck owners |

Pass `base_sha` for compare-and-swap against `/v1/tip`. On **main** (`NODE_ENV=main` or `ATELIER_REQUIRE_BASE_SHA=true`) empty `base_sha` is rejected. Optional `Idempotency-Key` / `Change-Id` headers on mutating routes (stored under `data/idempotency/`). Errors use `{ error: { code, message }, requestId, timestamp }`.

## MCP

```bash
ATELIER_MCP_ACTOR=alice ATELIER_MCP_API_KEY=alice-dev-key npm run mcp
```

Tools: `tip`, `list`, `read`, `history`, `view`, `create_team`, `create_work`, `claim`, `patch_work`, `event`, `transact`. No `run_git`.

## Git backends & proposal refs

- `ATELIER_GIT_BACKEND=local|github|gitlab` — gate remains sole writer to protected `main`.
- Agents may clone fetch-only and push only to `refs/heads/agent/<actor>/*` (enforced by `pre-receive` → shared `pre-receive-policy`).
- Promote via `POST /v1/proposals/promote`.

## Layout on disk

```text
data/
  canonical.git/     # bare repo (+ hooks/pre-receive)
  worktree/          # gate checkout
    meta/workflow.md
    teams/<id>.md
    work/<id>.md
  idempotency/       # durable retry keys
```

See [TODO.md](TODO.md), [docs/deploy.md](docs/deploy.md), and [docs/standards.md](docs/standards.md).

Standards: reference-only `../docs/docs` at commit `6af9aebc88dc1052e476d18429e7cc586892b327` (no submodule pin). Deployment tiers are **development** and **main** only.

## Document shape

Frontmatter: `id`, `kind`, `status`, `close_reason`, `owner`, `user`, `team`, `due_date`, `inspired_by`, `duplicate_of`, `events`.  
Body H2s: `Summary`, `Success Criteria`, `Notes`, `Links`.

## Develop

```bash
npm run check
npm run typecheck
npm test
npm run check:workflow-drift
npm run build
```
