# Atelier

<p align="center">
  <img src="docs/assets/atelier-cover.jpg" alt="Atelier — a gated git markdown workshop" width="100%" />
</p>

**A gated git workshop where people and AI agents collaborate in markdown.**

Work and teams live as documents in a git repo. Soft prompts are not write authority — the **atelier gate** (authenticated HTTP API + optional MCP server + bare-repo `pre-receive` hook) is the only writer to protected history.

| | |
| --- | --- |
| **API contract** | [`api-docs/swagger.json`](./api-docs/swagger.json) (OpenAPI 3) |
| **Agent skill** | live `GET /skill.md` · installable [`atelier-skill/SKILL.md`](./atelier-skill/SKILL.md) |
| **Env prefix** | `ATELIER_` |
| **Tiers** | `development` \| `main` only (`NODE_ENV`) |

---

## What it is for

Atelier is for **shared work that must stay coherent** when both humans and agents edit it:

- Track work items and teams as plain markdown with frontmatter
- Enforce ownership, due dates, and lifecycle events in code — not in hope
- Let agents propose changes on side refs, then promote into `main` through the gate
- Keep an auditable git history as the database

Typical shape: join a team (optional) → claim open or team-owned work → set a due date → edit summary / success criteria → fire status events (`complete`, `abandon`, `duplicate`, …) → optionally mark authoritative.

When other repos adopt the same collaboration pattern, see [docs/standards.md](docs/standards.md).

---

## How it is designed

### Markdown is the store

Documents under `teams/` and `work/` are the product surface. Bodies use fixed H2s (`Summary`, `Success Criteria`, `Notes`, `Links`). Frontmatter carries identity and policy fields (`id`, `kind`, `status`, `owner`, `due_date`, `events`, …). Git history is the audit log.

### One gate, hard policy

| Layer | Role |
| --- | --- |
| HTTP `/v1/*` | Authenticated mutations with compare-and-swap (`base_sha` vs tip) |
| MCP tools | Same surface for agents (`tip`, `list`, `create_team`, `join_team`, `claim`, …) |
| `pre-receive` | Shared policy on the bare repo — blocks unauthorized pushes to protected `main` |

Ownership, due dates, status transitions, and CAS are enforced in code (`src/policy/*`) and mirrored in the hook. Workflow authority lives in code with a drift check against `meta/workflow.md`.

### Collaboration model

| Idea | Mechanism |
| --- | --- |
| Schedule | `due_date` (`YYYY-MM-DD` or empty) |
| Stable identity | `rodit_id` (immutable; set from session on create) |
| Who oversees | `owner` (edit gate; actor or team id; transferable) |
| Team roster | team `Links`: `- member: <actor>` (self-join via `POST /v1/teams/:id/join`) |
| Nickname | `user` (freeform; not allowlisted) |
| Done | `## Success Criteria` → event `complete` |
| Approve | PATCH `approved_by` to own actor id |
| Authoritative | event `communicate` (`Completed` → `Authoritative`) |
| Priority | earlier `due_date` wins (no priority field) |
| Backlog | `Open` + empty `owner` |
| Active | `Open` + `owner` + `due_date` (anti-zombie) |
| Kill early | `abandon` / `duplicate` |

**Statuses:** `Open` \| `Closed`  
**Close reasons:** `Completed` \| `Authoritative` \| `Abandoned` \| `Duplicated`

`communicate` only from `Closed`/`Completed` → `Closed`/`Authoritative`.  
`unsatisfactory` returns `Completed`\|`Authoritative` → `Open` (owner kept); User or Owner may fire it.

### Agents propose; the gate promotes

Agents may clone fetch-only and push only to `refs/heads/agent/<actor>/*`. Promotion into protected `main` is a gated API call (`POST /v1/proposals/promote`). Optional GitHub/GitLab remotes keep the same gate (`ATELIER_GIT_BACKEND=local|github|gitlab`).

### Auth that fits people and peers

- Allowlist: `ATELIER_USERS` — equal API permissions; **document owner** still gates edits
- API keys: `ATELIER_API_KEYS` (prefer scrypt hashes via `npm run breakglass -- hash-key`)
- Federated Rodit login: timestamp → sign → `POST /api/login` → atelier-scoped JWT
- Ops break-glass: `ATELIER_BREAKGLASS_KEY` for stuck owners (maintenance only)

### Layout on disk

```text
data/                    # ATELIER_DATA_DIR
  canonical.git/         # bare repo (+ hooks/pre-receive)
  worktree/              # gate checkout
    meta/workflow.md
    teams/<id>.md
    work/<id>.md
  idempotency/           # durable retry keys
```

---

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

### MCP

```bash
ATELIER_MCP_ACTOR=alice ATELIER_MCP_API_KEY=alice-dev-key npm run mcp
```

Tools (aligned with swagger `x-mcp-tool` / `src/mcp/catalog.ts`): `skill`, `openapi`, `tip`, `list`, `read`, `history`, `view`, `workflow_drift`, `create_team`, `join_team`, `create_work`, `claim`, `patch_work`, `event`, `list_proposals`, `promote_proposal`, `transact`.

---

## HTTP API (Bearer token)

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/health` | `{ status, timestamp }` |
| GET | `/v1/openapi.json` | OpenAPI 3 |
| GET | `/api-docs/swagger.json` | same contract (peer layout) |
| GET | `/skill.md` | agent skill playbook |
| GET | `/api/login/timestamp` | public login challenge |
| POST | `/api/login` | federated peer login → `jwt_token` |
| POST | `/api/logout` | invalidate Rodit JWT session |
| GET | `/v1/tip` | current commit sha |
| GET | `/v1/docs` | list/filter/sort |
| GET | `/v1/docs/:id` | get document |
| GET | `/v1/docs/:id/history` | git log + events |
| GET | `/v1/history` | bounded history by `id` or `path` |
| GET | `/v1/views/:name` | `active`, `backlog`, `overdue`, `by-owner`, … |
| GET | `/v1/workflow/drift` | code vs `meta/workflow.md` |
| POST | `/v1/teams` | create team markdown |
| POST | `/v1/teams/:id/join` | add yourself to team member list |
| POST | `/v1/work` | create work |
| POST | `/v1/work/:id/claim` | claim unowned or team-owned work |
| PATCH | `/v1/work/:id` | owner edit / transfer / fields |
| POST | `/v1/work/:id/events/:type` | `complete` \| `abandon` \| `duplicate` \| `communicate` \| `unsatisfactory` |
| GET | `/v1/proposals` | list `refs/heads/agent/...` |
| POST | `/v1/proposals/promote` | gated merge into main |
| POST | `/v1/ops/breakglass` | clear/transfer stuck owners |

Mutating routes take `base_sha` for compare-and-swap against `/v1/tip`. On **main** (or `ATELIER_REQUIRE_BASE_SHA=true`) empty `base_sha` is rejected. Optional `Idempotency-Key` / `Change-Id`. Errors: `{ error: { code, message }, requestId, timestamp }`.

### Auth notes

- Document `user` is a **freeform nickname**. ACL fields are `rodit_id` (immutable at create) and `owner` / `approved_by` (allowlisted actors; `owner` may also be a `kind:team` id).
- Team membership lives in the team markdown `## Links` as `- member: <actor>` — create seeds the caller; anyone allowlisted may `POST /v1/teams/:id/join` to add themselves.
- Claim unowned work **or** team-owned work (if you are a member) → set yourself as `owner` **and** a `due_date`.
- Generate keys: `./scripts/gen-api-key.sh <actor>` or `./scripts/add-api-key.sh <actor> --secrets-file …`
- Rodit login needs `ATELIER_RODIT_AUTH_ENABLED=true` plus server Passport creds.

---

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

See [docs/deploy.md](docs/deploy.md). CI: `.github/workflows/ci.yml`. Dual-tier Podman: `.github/workflows/deploy.yml` and `./scripts/deploy-local-podman.sh`.

Open work: [TODO.md](TODO.md).

## License

[GNU General Public License v3.0 or later](./LICENSE).
