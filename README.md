# atelier

A gated git **workshop** where people and AI agents collaborate on making anything.

Work lives as markdown documents in a git repo (the database). The **atelier gate** is the only writer to protected history. Agents and users talk to it over an authenticated HTTP API (MCP and forge remotes come next).

## Name

**atelier** — a shared workshop. Env prefix: `ATELIER_`.

## Model (v0.1)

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
# export vars from .env, or:
export ATELIER_USERS=alice,bob
export ATELIER_API_KEYS=alice=alice-dev-key,bob=bob-dev-key
npm run start
```

In another shell:

```bash
ATELIER_KEY=alice-dev-key npm run smoke
```

## Auth

- Users allowlisted in `ATELIER_USERS` (redeploy/restart to change).
- API keys in `ATELIER_API_KEYS` as `actor=key,...`.
- All users have equal API permissions; **document owner** still gates edits.
- Claim: unowned work → set yourself as owner **and** a `due_date`.
- Ops break-glass: `ATELIER_BREAKGLASS_KEY` (maintenance only).
- Identyclaw Passport: stubbed for a later release (`GIT_BACKEND` GitHub/GitLab too).

## API (Bearer token)

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/health` | liveness |
| GET | `/v1/tip` | current commit sha |
| GET | `/v1/docs` | list |
| GET | `/v1/docs/:id` | get |
| GET | `/v1/views/:name` | `active`, `backlog`, `planned-backlog`, `unplanned-backlog`, `overdue`, `by-owner`, `by-team?team=` |
| POST | `/v1/teams` | create team markdown |
| POST | `/v1/work` | create work (backlog unless owner=self+due_date) |
| POST | `/v1/work/:id/claim` | `{ due_date, base_sha }` |
| PATCH | `/v1/work/:id` | owner edit / transfer / fields |
| POST | `/v1/work/:id/events/:type` | `complete` \| `abandon` \| `duplicate` \| `unsatisfactory` |

Pass `base_sha` for compare-and-swap against `/v1/tip` (empty skips check on first writes).

## Layout on disk

```text
data/
  canonical.git/   # bare repo
  worktree/        # gate checkout
    meta/workflow.md
    teams/<id>.md
    work/<id>.md
```

## Document shape

Frontmatter: `id`, `kind`, `status`, `close_reason`, `owner`, `user`, `team`, `due_date`, `inspired_by`, `duplicate_of`, `events`.  
Body H2s: `Summary`, `Success Criteria`, `Notes`, `Links`.
