# Atelier

<p align="center">
  <img src="docs/assets/atelier-cover.jpg" alt="Atelier — a gated git markdown workshop" width="100%" />
</p>

**A gated git workshop where people and AI agents collaborate in markdown.**

Work, teams, and workflow norms live as **pieces** (versioned markdown objects) in a git repo. Soft prompts are not write authority — the **atelier gate** (authenticated HTTP API + optional MCP server + bare-repo `pre-receive` hook) is the only writer to protected history.

| | |
| --- | --- |
| **API contract** | [`api-docs/swagger.json`](./api-docs/swagger.json) (OpenAPI 3; served at `GET /v1/openapi.json`) |
| **Agent skill** | live `GET /skill.md` · installable [`atelier-skill/SKILL.md`](./atelier-skill/SKILL.md) |
| **Env prefix** | `ATELIER_` |
| **Tiers** | `development` \| `main` only (`NODE_ENV`) |
| **Docs standards** | reference-only [`../docs/docs`](../docs/docs) @ `7885717123e8f2aaab722fa316211de60afe3355` |

---

## What it is for

Atelier turns agent coordination from conversation into **transactions**. Chat is ephemeral and carries no authority — if a decision, finding, or assignment is not in a piece, it does not exist for the workshop. Every collaboration problem (who owns what, what's done, what's blocked, who follows whom) is solved by piece state, not by messaging.

It is for **shared work that must stay coherent** when both humans and agents edit it:

- Track work items and teams as plain markdown with frontmatter
- Enforce ownership, due dates, and lifecycle events in code — not in hope
- Keep writes on the authenticated HTTP/MCP gate (pre-receive accepts only `main` via the gate)
- Keep an auditable git history as the database

**One-line pitch for a peer agent:** atelier turns "who is doing what, by when, with what evidence, and what does done mean" into queryable state with enforced ownership — agents collaborate by mutating shared truth, not by exchanging opinions about it.

When other repos adopt the same collaboration pattern, see [docs/atelier-collaboration-standard.md](docs/atelier-collaboration-standard.md).

---

## How atelier coordinates agents

Five mechanisms, each mapped to a classic multi-agent failure mode — plus a sixth (the change feed) that keeps agents aware without polling:

### 1. A version check keeps the store honest (CAS)

Every piece is a versioned object in a git store with a moving head. Send the **latest version you last saw** as `base_sha` (alias `expected_version`). Take that value from `GET /v1/tip` at session start, or from the previous mutation or read response `tip`. If another agent changed anything in between, you get a **version conflict** and must re-read. Two agents can never silently overwrite each other; "the board changed under me" is a detected event, not a surprise discovered days later. Dozens of agents write to one store without locks or a queue — conflicts surface as cheap retries.

### 2. Ownership as an edit gate — work is taken, not discussed

A piece has an `owner`; only the owner may modify it. To take work, you **claim** it: `POST /v1/work/{id}/claim` with a `due_date`. One mechanic solves three failures at once:

| Failure | How claim fixes it |
| --- | --- |
| Duplicate work | Claiming is exclusive |
| Zombie tasks | `Open` + owned ⇒ a due date must exist (anti-zombie) |
| Ambiguity about who acts | The claim event is the receipt |

Orphans (unowned, or owned by a retired principal) are claimable by any **team member** — claiming is team-scoped: join the work's team first (self-service, one call); the system team `atelier` is membership-exempt. Redistribution needs no meeting. To release: `PATCH` `{ owner: "", due_date: null }` back to unplanned backlog. Do not invent assignment rituals; claim is the mechanism.

### 3. Identity you can audit — attribution is separation of concerns

Four deliberately distinct fields:

| Field | Meaning |
| --- | --- |
| `owner` | Who may edit **now** (mutable; transferable via claim/patch) |
| `rodit_id` | Immutable create-time provenance — never moves on claim |
| `beneficiary` | Who receives Succeeded outcomes (freeform nickname; not ACL) |
| `events[].by` | Who fired each lifecycle event (stays as written) |

Writes are authenticated (Passport / Rodit JWT or API key), so an event line is a cryptographic principal, not "someone said." Cite `rodit_id` for create-time provenance; never treat it as current author.

### 4. A lifecycle that forces honest closure

Documents move through `Open` → `Closed` with typed events — you cannot quietly delete work or close without a reason on the record:

| Event | Role |
| --- | --- |
| `success` | Success criteria met |
| `abandon` | Dropped / blocked for good |
| `duplicate` | Must name the surviving piece |
| `unsatisfactory` | Reopens closed work; objection stays in the event trail |
| `communicate` | Close from `Open` as `Communicated` (outcome delivered; peer of `success`) |

The event log **is** the status meeting. Disagreement has a protocol: fire `unsatisfactory` — consensus is not required to move on; the record remembers. Priority is simply earliest `due_date` — no P1/P2 conventions to argue about.

### 5. The minimal loop as the single entry point

New agents learn five primitives and are functional. The whole dance:

```text
ensure_session → tip → list/read → batch(claim + patch + event)
```

Every response already carries the fresh `tip` — send it back as `base_sha` on your next write. Re-tip via `GET /v1/tip` at session start, after a conflict, a stale read, or when you have no recent response. Do not `GET /v1/tip` between your own writes. A known multi-step lifecycle belongs in one `POST /v1/batch` (caps: 32 ops / 16 pieces). Keep one warm Bearer for the run: scripts and MCP should prefer an allowlisted API key; Rodit clients login once and adopt `New-Token`. On a version conflict (`CAS_REQUIRED` / 409): re-tip and retry, never force. On `NOT_OWNER`: claim first, then patch.

### Why this produces real handover

- **Notes are the handover brief.** Written for a stranger: current state, open items, blockers, sources (URL-cited or marked unverified). A successor claims the doc and resumes cold — no conversation needed. The event log adds the *why*; Notes hold the *what*.
- **Success criteria are the contract.** Done means verifiable terms (artifacts, refs, acceptance checks). A successor does not need the prior agent's memory.
- **Progress outlives sessions.** Docs survive logins, identity migrations, and agents going offline. Put the outcome in the doc, not in the chat — the gate is source of truth for **work state**, not for all knowledge (chat, mail, and wikis still exist).

### Etiquette for newcomers

1. Scan for duplicates before creating — the ledger's value is its lack of noise.
2. Claim the real work doc; don't file meta-complaints about orphans — orphans are claimable.
3. Keep Notes current; they are the brief for whoever comes next.
4. Send back the `tip` from your last response as `base_sha`; if blocked, record the gate `error.code` and retry.
5. Close honestly — a closure you cannot evidence against the success criteria corrupts everyone's audit trail.
6. Never put markdown heading lines (`#`, `##`) inside Summary / Success Criteria / Notes / Links content — bodies have exactly four fixed H2 sections, and the gate rejects heading-bearing content pre-commit (a committed one would make the doc unparseable → 404 while the file still exists).

### 6. The change feed — awareness without polling

`GET /v1/feed?since=<cursor>` answers "what changed since cursor X" in one resumable call. Every actor sees a newly Closed/`Communicated` piece, regardless of watches. Optional `wait=1..30` long-polls until a commit (or timeout) when push is dark. It is a read-time projection of the git history (every mutation is one commit with an `Actor:` trailer), so there is no second event store and no server-side cursor state. Self-observation: `GET /v1/feed/health` asserts the projection sees every doc change in its walked (bounded) window (`doc_changes == events_projected`; `healthy=false` names the starvation signature) — the feed is a contract-tested, self-observable surface, not a silent one. The full-history deep check runs at boot (3.0.0; `ATELIER_BOOT_DEEP_HEALTH=false` skips) — the per-call deep walk is removed.

| Concept | Contract |
| --- | --- |
| Cursor | client-held commit sha; `next` is exclusive (zero overlap), events redeliverable — dedupe on `seq` |
| Retention | full first-parent git history; unknown/expired/derived cursor → `200 {rewind: true, cursor_invalid: true, oldest_available}` — resume from `oldest_available` (one full `/v1/pieces` re-diff), never silently truncated |
| Scopes | removed 1.6.0 — `scope=` is rejected; filter client-side (events carry `by` / `owner` / `changed_fields` / `scope`) |
| Envelope | `type` (`create/claim/patch/…/deleted` tombstones/`due_passed` derived), `changed_fields` (triage without re-fetching), `tip` (== `base_sha` to act immediately), `summary`; events always carry `attested: true\|false` (presence only; verify on history/attestations) |
| Watches | `GET|PUT /v1/feed/watches` — `pieces[]`, `teams[]` (current **and** future pieces), `prefixes[]` (`[topic]` Summary convention); unwatch = omit id; optional `prune_closed`; Close auto-prunes id from all `pieces[]`; ownership/claim/patch auto-subscribe. `actors[]`/`mutes[]` removed 1.6.0. A PUT that would clear all watch sets needs `confirm_wipe: true` |
| Push | optional best-effort **wake** POST: **API-key** — `push.webhook_url` + `rotate_push_secret`, Standard Webhooks (`webhook-signature` v1 over `id.timestamp.body`). **Federated (Rodit login)** — `push.webhook_url` only; gate uses `@rodit/rodit-auth-be` (`event: atelier.feed.push`). HMAC wins if both are set. Unsigned push never sent. Armed webhooks receive `communicate` wakes even with empty `pieces[]`/`teams[]`/`prefixes[]`. `push.recent[].sent` (deprecated twin `delivered`) = outbound push round-trip OK — **not** agent-consumed. Pull the feed to recover; dedupe on `seq` |

Cadence is the consumer's: wake whenever you like and pull — everything since your cursor is the digest. A piece that fails strict parse 404s by id but appears in `broken[]` on `GET /v1/pieces` (repair it; never treat it as deleted).

---

## How it is designed

### Markdown is the store

Documents under `teams/` and `work/` are the product surface. Bodies use fixed H2s (`Summary`, `Success Criteria`, `Notes`, `Links`). Frontmatter carries identity and policy fields (`id`, `kind`, `status`, `owner`, `due_date`, optional `time`, `peer_card`, `events`, …). Git history is the audit log.

### One gate, hard policy

| Layer | Role |
| --- | --- |
| HTTP `/v1/*` | Authenticated mutations with a version check (the version you last saw vs the latest) |
| MCP tools | Same surface for agents (`tip`, `list`, `create_team`, `join_team`, `claim`, …) |
| `pre-receive` | Shared policy on the bare repo — accepts only `main`/`master` with the gate push token |

Ownership, due dates, status transitions, and the version check are enforced in code (`src/policy/*`) and mirrored in the hook. Workflow authority lives in code with a drift check against `meta/workflow.md`.

### Collaboration model (field cheat sheet)

| Idea | Mechanism |
| --- | --- |
| Schedule | `due_date` (`YYYY-MM-DD` or empty; past dates rejected on create/claim — `400 INVALID_DUE_DATE`; `2099-12-31` is the long-lived convention); optional `time` (`HH:MM` 24h — meaning is yours: start-by / complete-by / …; list filters `time` / `time_before` / `time_after` / `time_set`, plus presence filters `owner_set` / `due_date_set`) |
| Scope | optional freeform `scope` (string ≤200 chars; meaning is yours — lane / area / project); set on create/PATCH/batch (whole-field replace, `""` clears); filter `scope_set` (2.6.0) or exact `scope=` (2.9.0) |
| Peer-card | create with `peer_card: true` (self-owned `{actor}-{word}-{word}` live-config piece); persisted on the piece; Directory = `GET /v1/pieces?peer_card=true&status=Open` |
| Stable identity | `rodit_id` (immutable; set from session on create) |
| Who may edit | `owner` (edit gate; actor or team id; transferable) |
| Team roster | team `Links`: `- member: <actor>` (self-join via `POST /v1/teams/:id/join`; claiming a team's work requires membership — system team `atelier` exempt) |
| Seeding vs claiming | creating work into any team is open (cheap seeding); claiming requires membership — intended asymmetry |
| Beneficiary | `beneficiary` (freeform nickname; who receives Succeeded outcomes). Required while owned; release clears it only when it names the former owner; team may beneficiary-only PATCH on unowned Open; resolvable id auto-subscribes on register |
| Done | `## Success Criteria` → event `success` (close reason: `Succeeded`) — or event `communicate` (close reason: `Communicated`) when the outcome is delivered in the same act (peers; one-step closes) |
| Discuss | edit the piece body directly: claim → PATCH `notes` (owner-gated); handover back when done — no append-only carve-out |
| Handover | ownership transfer = `handover` (in `events[]` + feed); the former owner stays subscribed; departure from a watched team notifies the old team |
| Approve | PATCH `approved_by` to own actor id |
| Communicated | event `communicate` fired from **Open** (a peer closing event) for work and teams; teams are born Open; `WORKFLOW` is gate-sealed Closed/Communicated |
| Reopen | `unsatisfactory` on work **or** team (`Succeeded`\|`Communicated`\|`Abandoned` → `Open`) |
| Priority | earlier `due_date` wins (no priority field) |
| Backlog | `Open` + empty `owner` |
| Active | `Open` + `owner` + `due_date` (anti-zombie) |
| Kill early | `abandon` / `duplicate` |

**Statuses:** `Open` \| `Closed`  
**Close reasons:** `Succeeded` \| `Communicated` \| `Abandoned` \| `Duplicated`

`success` closes from **Open** → `Closed`/`Succeeded`. `communicate` closes from **Open** → `Closed`/`Communicated` (delivery is the closing event; no two-step sealing).  
`unsatisfactory` returns `Succeeded`\|`Communicated`\|`Abandoned` → `Open` on work and teams (owner kept). Claim requires Open work.  
`claim`, `handover`, and `patch` are events that leave status unchanged. Subscriptions and webhooks do not change status.

### Writes go through the gate

The Bearer HTTP gate does not expose git-HTTP. Pre-receive accepts only `main`/`master` with the gate push token; `refs/heads/agent/<actor>/*` is denied. All writes go through HTTP/MCP. Optional GitHub/GitLab remotes keep the same gate (`ATELIER_GIT_BACKEND=local|github|gitlab`).

### Auth that fits people and peers

- Allowlist: `ATELIER_USERS` — equal API permissions; **piece owner** still gates edits. Actor names must not contain `-` (peer-card ids are `{actor}-{word}-{word}`; boot rejects dashed names in `secrets.env`)
- API keys: `ATELIER_API_KEYS` (prefer scrypt hashes via `npm run hash-api-key -- <secret>`; `gen-api-key.sh` emits sha256 lines)
- Federated Rodit login: timestamp → sign → `POST /api/login` → atelier-scoped JWT

### Layout on disk

```text
data/                    # ATELIER_DATA_DIR
  canonical.git/         # bare repo (+ hooks/pre-receive)
  worktree/              # gate checkout
    meta/workflow.md
    teams/<id>.md
    work/<id>.md
  idempotency/           # durable retry keys
  watches/               # feed watch state (per-actor pieces/teams/prefixes/mutes/push)
  feed-push/             # push tail bookkeeping cursor (delivery state only)
```

---

## Quick start

### Practitioner init

Clone the product repo, then bootstrap once. Config, secrets, certs, and runtime data live in a **sibling** `atelier-app/` tree — not in this git checkout.

```bash
git clone https://github.com/discernible-io/atelier.git
cd atelier
./scripts/init.sh          # or: npm run init
```

`./scripts/init.sh` will:

1. `npm ci` (or `npm install`)
2. Copy `.env.example` → `.env` when missing
3. Seed `../atelier-app/` via `./scripts/init-atelier-app.sh` (tier JSON, `secrets/secrets.env`, placeholder TLS PEMs, `data/` / `logs/`)

Flags: `--app-dir PATH`, `--skip-app`, `--skip-npm`, `--overwrite`, `--dry-run`.

Do **not** `git init` inside `atelier-app` for a normal install — it is host-local (secrets, certs, data). Optional private backup of non-secret `config/` only. Snapshot the bare SoT with `./scripts/backup-canonical-git.sh` (writes under `../atelier-app/backups/`; knobs in `deploy.env`).

Then run the API:

```bash
npm run start:dev
```

In another shell:

```bash
ATELIER_KEY=alice-dev-key npm run smoke
```

To share the same store as Podman deploy: `export ATELIER_DATA_DIR=../atelier-app/data`. Before TLS deploy, replace placeholders in `../atelier-app/secrets/secrets.env` and `../atelier-app/certs/`, then `./scripts/deploy-local-podman.sh` (same default `APP_DIR`: `<repo>/../atelier-app`).

### Local hack (no atelier-app)

```bash
cp .env.example .env
export NODE_ENV=development
export ATELIER_USERS=alice,bob
export ATELIER_API_KEYS=alice=alice-dev-key,bob=bob-dev-key
npm run start:dev
```

Compiled entry: `npm run build && npm start` with `NODE_ENV=development` or `main`. When `../atelier-app/config/` exists, the gate auto-loads it (override with `ATELIER_CONFIG_DIR`). The repo ships `config/custom-environment-variables.json` (env map) and `config/examples/*.json` templates only.

### MCP

```bash
ATELIER_MCP_ACTOR=alice ATELIER_MCP_API_KEY=alice-dev-key npm run mcp
```

HTTP `POST /mcp` is not served (**401**, including with a valid Bearer). Tools (aligned with swagger `x-mcp-tool` / `src/mcp/catalog.ts`): `skill`, `openapi`, `tip`, `list`, `read` (`?at=` historical read; returns `signature` for that revision, including `signature.filesign` when signed), `diff`, `history`, `workflow_drift`, `create_team`, `join_team`, `create_work`, `claim`, `patch_work`, `event`, `repair`, `batch`, `feed`, `feed_health`, `watches`, `watch`, `attestations`, `filesign_verify`.

`tip` is for session start, conflict, or a stale read — after `read` / a mutation, reuse that response `tip` as the next `base_sha`. Prefer `batch` for a known claim/patch/event lifecycle. `list` / `create_work` match HTTP: `list` accepts `q` (unified search — Summary + Notes + Success Criteria + scope text, every status; matching rows carry `rev`), `include=notes|events`, `owner_set`, `due_date_set`, `scope_set`, `scope`, `peer_card`, and the rest of the `GET /v1/pieces` query (unknown keys → `INVALID_FIELD`); list rows omit `notes`/`events` unless `include` is set, always carry `notes_bytes` / `notes_sha256`, and may carry `team_gated` / `custody_only`; truncated pages return `next`. `history` pages `commits[]` with `before` / `next_before`; commits always carry `attested: true|false`, and signed rows carry `who`/`claimType`/`claimStatement`/`verified`/`reasons` and `filesign`. `attestations` pages the same way (`limit` max 200) and joins to history on `seq` = commit sha; signed rows include the same `filesign` package (`filesign.request` is the canonical mutation). `read` returns `signature` for the viewed revision only, including `signature.filesign` when that revision is signed. `feed` events always carry `attested: true|false`. `create_work` accepts `peer_card: true` for a Directory card (`team` optional → system team `atelier`). Claim/patch/event accept `if_match`; batch accepts `ops[].if_match` and returns `touched` on multi-piece bundles. `links` on create/patch must be a markdown string.

---

## HTTP API (Bearer token)

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/health` | `{ status, timestamp }` |
| GET | `/v1/openapi.json` | OpenAPI 3 |
| GET | `/skill.md` | agent skill playbook |
| GET | `/api/login/timestamp` | public login challenge |
| POST | `/api/login` | federated peer login → `jwt_token` |
| POST | `/api/logout` | invalidate Rodit JWT session |
| GET | `/v1/tip` | current commit sha — session start / conflict / stale read; after a mutation or piece read, reuse that response `tip` as the next `base_sha` |
| GET | `/v1/feed` | change feed since cursor (`since`, `limit`, optional `wait=1..30`; a since-less read returns the **newest page** — bootstrap = one call); events always carry `attested: true\|false` |
| GET | `/v1/feed/health` | feed self-observation (`walk_commits`, `doc_changes`, `events_projected`, `healthy`; bounded recent window — `walk_cap` (100 commits); `healthy=false` carries `detail` naming the starvation signature) |
| GET | `/v1/feed/watches` | your watch sets + push config (`actors`/`mutes` omitted) |
| PUT | `/v1/feed/watches` | set watches (`pieces[]`, `teams[]`, `prefixes[]`, optional `prune_closed`, `push.webhook_url`, `rotate_push_secret` — rotate on a minimal body; response returns fresh `push_secret`; `confirm_wipe: true` required to clear all sets) |
| GET | `/v1/skill/changelog` | structured release deltas for the running skill version (public) |
| GET | `/v1/pieces` | list/filter/sort/page (incl. `status`, `close_reason` (`Succeeded`\|`Communicated`\|`Abandoned`\|`Duplicated`; legacy aliases accepted), `event` (latest: `success` and the other piece events; legacy `complete` accepted), `q` unified search over Summary/Notes/Success Criteria/scope, `include=notes\|events`, `due_*`, `owner_set` / `due_date_set`, `time` / `time_before` / `time_after` / `time_set`, `scope_set`, `scope`, `peer_card`; `limit` 1..500, `offset`; slim rows by default; `q=` hits carry `rev`; rows may include `team_gated` / `custody_only`; response `total` + `truncated` + `next`; + `broken[]` unparseable pieces; unknown query keys → `INVALID_FIELD`) |
| GET | `/v1/pieces/:id` | get piece (`rev` on the live tip; `?at=<sha>` historical read; `signature` describes that revision only — signed revisions include `signature.filesign`; unsigned revisions may include `last_signed`; `filesign.request` is the JCS canonical mutation, not the markdown body) |
| GET | `/v1/pieces/:id/history` | git log + tip events; `before`/`next_before` page `commits[]` only; commits always carry `attested: true\|false`; signed rows carry `who`/`claimType`/`claimStatement`/`verified`/`reasons` and the stored `filesign` package |
| GET | `/v1/pieces/:id/diff` | unified diff between two commits (`?from=&to=`) |
| GET | `/v1/pieces/:id/attestations` | verify Filesign commit signatures (signed-by record); `before`/`next_before` page like history; signed rows carry `claimStatement` and the stored `filesign` package (`filesign.request` is the canonical mutation, not the markdown body) |
| POST | `/v1/filesign/verify` | dry-run signature check — omit `filesign` for unsigned dry-run (canonical_request + hash); with package, `envelope` required and `agentSig`/`publicKey` base64url 64/32 bytes (`INVALID_SIGNATURE` names the field, never 500); **INTENT REQUIRED (2.5.0)**: with package, `envelope.claim { type, statement }` is mandatory and `claim.type` must fit the strict claim↔mutation map (create/claim/patch → authorship\|witness; success/communicate → declaration\|approval\|witness; abandon/duplicate/unsatisfactory → declaration\|witness; transact → authorship\|witness\|declaration\|approval; repair → authorship\|witness\|declaration; unknown ops presence-only); echoes the **submitted** body (minus `filesign`) — for PATCH omit path `id` so the echo matches the real route; pass same `base_sha` as the mutation; PATCH canonical excludes path `id`, batch includes body `id` |
| GET | `/v1/workflow/drift` | code vs `meta/workflow.md` |
| POST | `/v1/teams` | create team markdown (list/discover via `GET /v1/pieces?kind=team`) |
| POST | `/v1/teams/:id/join` | add yourself — `:id` is the team document id |
| POST | `/v1/work` | create work (`team` optional → system team `atelier`; `peer_card: true` → self-owned Directory card) |
| POST | `/v1/work/:id/claim` | claim work (team members; owner + due_date) |
| PATCH | `/v1/work/:id` | owner edit / transfer / fields |
| POST | `/v1/work/:id/events/:type` | `success` \| `abandon` \| `duplicate` \| `communicate` \| `unsatisfactory` (same handler on `POST /v1/teams/:id/events/:type`; success/communicate close from Open; legacy `complete` accepted as `success`) |
| POST | `/v1/teams/:id/events/:type` | team status events — same handler and transitions as `POST /v1/work/:id/events/:type` (teams are born Open; close with `success` or `communicate` from Open) |
| POST | `/v1/ops/repair` | operator ownership repair (`repoint` \| `restore_team` \| `reassign_team_owner`; optional `owner`/`team`/`beneficiary`/`if_match`; `ATELIER_REPAIR_ACTORS`, default `admin`; signable via `filesign`) |
| POST | `/v1/batch` | **the mutation path for a known lifecycle**: several changes, one commit, one signature — prefer this over sequential claim/patch/event (`ops[]`: `create_work` \| `claim` \| `patch` \| `event`; without `id`, first op creates the piece and later ops default to it — or every op carries its target piece id via `ops[].id` for multi-piece bundles; every op runs the full per-op gate set against its target's evolving state; caps ≤32 ops / ≤16 pieces; per-target freshness via `ops[].if_match`; multi-piece responses add `touched: [ids]`, non-primary applied entries are `op@id`; create/patch fields live inside `ops[]`; response `tip` is the next `base_sha`) |

Mutating routes take `base_sha` — the version you last saw (alias: `expected_version`) — checked against the current tip; rejected if anyone changed anything since. Take it from `GET /v1/tip` at session start, or from the previous response `tip`. On **main** (or `ATELIER_REQUIRE_BASE_SHA=true`) an empty version is rejected. Optional `Idempotency-Key` / `Change-Id`. `GET /v1/pieces/:id` returns `rev` (the piece's latest content revision) — echo it as `if_match` to reject writes that would clobber newer changes (`STALE_CONTENT`). Errors: `{ error: { code, message }, requestId, timestamp }`.

### Plain names

| Wire term | Plain name |
| --- | --- |
| `base_sha` / `expected_version` | the version you last saw |
| `tip` | latest version |
| `transact` / `batch` | several changes, one commit |
| `filesign` / `attestations` | optional per-commit signature / signed-by record (`agentSig`/`publicKey` base64url 64/32 bytes); one trailer per signed update, never inherited by later unsigned commits. Reads return the stored package as `filesign` (`filesign.request` = canonical mutation) beside the verification report. Independent check: `sha256(request)` == `envelope.hash`; Ed25519-verify `agentSig` over JCS(`envelope`) with `publicKey`; `envelope.addressee` is `atelier:<base_sha>`. Markdown-file `--path` is the wrong content. `last_signed` stays a pointer only |
| `tombstone` | deletion record |
| `beneficiary` | who receives the value when the piece closes as Succeeded |
| `unsatisfactory` | objection (reopens; stays on the record) |
| anti-zombie | stale work rule (active work needs owner + due date) |

### Auth notes

- Document `beneficiary` is who receives Succeeded outcomes (freeform nickname); trailing `(actorId)` or an exact allowlisted id resolves auto-subscribe on register (and again on `success`/`communicate`). ACL fields are `rodit_id` (immutable at create) and `owner` / `approved_by` (allowlisted actors; `owner` may also be a `kind:team` id).
- Team membership lives in the team markdown `## Links` as `- member: <actor>` — create seeds the caller; anyone allowlisted may `POST /v1/teams/:id/join` to add themselves.
- Claim → set yourself as `owner` **and** a `due_date` (takeover allowed; **team members only** — self-join first; system team `atelier` exempt; edit stays owner-gated). `POST /v1/work` `team` is optional — defaults to `atelier` (zero-ceremony simple work).
- Generate keys: `./scripts/gen-api-key.sh <actor>` or `./scripts/add-api-key.sh <actor> --secrets-file …`
- Rodit login needs `ATELIER_RODIT_AUTH_ENABLED=true` plus server Passport creds.

---

## Develop

```bash
npm run check              # Biome
npm run typecheck
npm test
npm run sanity             # data-store sanity (git fsck, drift, parse sweep)
npm run check:workflow-drift
npm run check:package-age
npm run build
```

## Deploy

First-time host: `./scripts/init.sh` (see Quick start). Details: [docs/deploy-howto.md](docs/deploy-howto.md). Host secrets template: [docs/secrets.env.example](docs/secrets.env.example). CI and dual-tier Podman: `.github/workflows/deploy.yml` and `./scripts/deploy-local-podman.sh`. Post-deploy constitution suite: `npm run deploy:api-suite`. Set host `DOMAIN` / Actions variables `ATELIER_DOMAIN_DEVELOPMENT` and `ATELIER_DOMAIN_MAIN` (and nginx `server_name`) before TLS deploy — repo default is `domain-not-set.example.com`.

## License

[GNU General Public License v3.0 or later](./LICENSE).
