import { SKILL_VERSION } from "./skill-content.js";

/**
 * @deprecated 1.9.5 — skill changelog lives on WORKFLOW Notes (not a separate
 * non-normative piece). Kept for boot migration / dual-read of old files.
 */
const GATE_CHANGELOG_ID = "GATE_CHANGELOG";
/** @deprecated 1.9.5 — see GATE_CHANGELOG_ID. */
export const GATE_CHANGELOG_PATH = "meta/gate-changelog.md";

const VERSION_LINE_RE = /^Current deployed skill version:\s*(\S+)\s*$/m;

/**
 * Structured release deltas shipped with the gate binary (wishlist #2 / #2s).
 * Bump SKILL_VERSION and add a row here in the same commit.
 */
export const SKILL_RELEASE_DELTAS: Record<string, readonly string[]> = {
  "5.0.0": [
    "BREAKING vocabulary: event `complete` is now `success`; close reasons `Success`/`Completed` are `Succeeded` and `Authoritative` is `Communicated`. Closing still fires from Open. Legacy `complete`/`Success`/`Completed`/`Authoritative` are accepted on write and normalized on read.",
    "BREAKING lifecycle: work and teams share one status machine and are born Open. Existing Closed teams stay Closed; close_reason `Authoritative` reads as `Communicated`. Team custody stays special: join to claim that team's work; teams themselves are not claimed; members may patch team content and reseal. WORKFLOW stays Closed/Communicated and gate-sealed.",
    "WORKFLOW Notes now list every status and event with an explanation, a mermaid lifecycle diagram, and how subscriptions and webhooks relate to statuses and events. Subscriptions and push do not change status.",
    "Store migration: `./scripts/migrate-schema-5.sh` snapshots `canonical.git` first, then rewrites stored `complete`/`Success`/`Completed`/`Authoritative` bytes to `success`/`Succeeded`/`Communicated`. Existing Closed teams stay Closed. Dry-run is the default; `--yes` applies.",
    "A newly Closed/`Communicated` piece is workshop-wide: every actor sees that `communicate` event on `GET /v1/feed`, regardless of watches. Armed webhooks receive the same wake. Later patches on the Closed piece stay on the ordinary relevance rules.",
  ],
  "4.2.2": [
    "F11 (quilt-wired-stool): the peer_card list filter is now a STRICT boolean (true|false|1|0, matching the swagger enum). Other values used to silently coerce to false and flip the filter to non-cards-only; they now fail with 400 INVALID_FIELD naming the remedy: find an actor's card via peer_card=true&owner=<actor> or read it by id (GET /v1/pieces/{actor}-{word}-{word}).",
  ],
  "4.2.1": [
    "Skill clarity (quilt-wired-stool item 2): status events require ownership — unowned pieces reject ALL status events with NOT_OWNER (claim first). Carve-outs: owning-team members may fire unsatisfactory and reseal/patch team content; team members may beneficiary-only PATCH unowned Open pieces.",
    "Contract-surface alignment pass: swagger EventRequest/CreateTeamRequest now document filesign (both routes process signatures); base_sha expected_version alias described uniformly; MCP create_team is signable, batch ops accept replace_peer_card, batch body accepts expected_version, patch_work accepts rodit_id; README claim map includes repair → authorship|witness|declaration; catalog repair/watch descriptions corrected.",
  ],
  "4.2.0": [
    "Operator repair: POST /v1/ops/repair (MCP repair) with action repoint | restore_team | reassign_team_owner. Callers in ATELIER_REPAIR_ACTORS (default admin). Team pieces are not claimed; NOT_OWNER no longer promises team-piece claim.",
    "Team-member symmetry: owning-team members may PATCH team content and complete/communicate a team piece (system team atelier stays owner-gated for those). unsatisfactory member challenge unchanged.",
    "List rows always carry notes_bytes and notes_sha256 (stub detection without include=notes). PATCH allowlist is route-specific: name/duplicate_of/peer_card on PATCH → 400. Duplicate event uses payload duplicate_of or the piece field.",
  ],
  "4.1.0": [
    "BREAKING: retired GET /v1/history — history lives only at GET /v1/pieces/{id}/history. MCP history requires id (path addressing dropped).",
    "BREAKING: retired GET /v1/proposals and POST /v1/proposals/promote, plus MCP list_proposals and promote_proposal. Pre-receive accepts only main/master with the gate push token; refs/heads/agent/<actor>/* are denied.",
    "BREAKING: retired GET /api-docs/swagger.json — contract stays at GET /v1/openapi.json (repo file api-docs/swagger.json remains the source of truth). Retired GET /api/skill.md — playbook stays at GET /skill.md.",
  ],
  "4.0.15": [
    "Contract alignment: README, OpenAPI path docs, MCP catalog, and skill teach the same CAS loop — reuse mutation/read `tip` as the next `base_sha`, `GET /v1/tip` at session start / conflict / stale read, prefer `POST /v1/batch` for a known lifecycle, keep one warm Bearer. `communicate` closes from Open (peer of `complete`).",
  ],
  "4.0.14": [
    "Post-commit path no longer rebuilds the full piece inventory before the next request: a local write patches the warm inventory, and the feed push tick yields the event loop so the following HTTP call can run first. Skill/MCP: reuse mutation/read `tip` as the next `base_sha` (do not `GET /v1/tip` between your own writes); prefer `POST /v1/batch` for a known multi-step lifecycle; keep one warm Bearer (API key for scripts/MCP; Rodit login once).",
  ],
  "4.0.13": [
    "Read-only Filesign package export: signed GET /v1/pieces/{id} `signature.filesign`, history `commits[]`, and `/attestations` rows return the stored `identyclaw.filesign.v1` trailer (`envelope`, `agentSig`, `publicKey`, `request`) beside the existing verification report. `request` is the JCS canonical mutation, not the markdown body. Independent check: sha256(request) == envelope.hash; Ed25519 verify agentSig over JCS(envelope) with publicKey; addressee is `atelier:<base_sha>`. Unsigned revisions omit `filesign`; `last_signed` stays a pointer and does not embed an older package. Anyone who can read the piece can read the public package. `@rodit/verify-signature --path` of the markdown file is the wrong content for atelier signatures. A valid signature proves authorship of those request bytes against the named tip, not that the claim text is true.",
  ],
  "4.0.12": [
    "Signature read polish: history commits[], feed events, and GET /v1/pieces/{id} `signature` always send `attested: true|false` (unsigned is no longer implied by omission). Signed history and attestation rows carry `who`, `claimType`, `claimStatement`, `verified`, and `reasons`, so a timeline UI can paint Signed / Signature failed from one history call. Piece GET `signature` describes the viewed revision only; when that commit is unsigned, `last_signed` names the newest older signed commit and never implies later unsigned commits are signed. `GET /v1/pieces/{id}/attestations` accepts `before` / returns `next_before` like history (`limit` max 200). When `verified` is true, an offline-unchecked API-challenge reason is informational.",
  ],
  "4.0.11": [
    "Contract alignment: README, OpenAPI, MCP catalog, and skill now describe the same gate. List `q=` is unified search (Summary + Notes + Success Criteria + scope); list `scope=` exact-matches the tag. `communicate` closes from Open (4.0.0 peer of `complete`). Feed `scope=` stays removed (1.6.0) — filter client-side. MCP `list`/`history`/`claim`/`patch`/`event`/`batch`/`watch` accept the same HTTP fields (`scope`, `before`, `if_match`, `ops[].if_match`, `confirm_wipe`) and return HTTP-parity list rows (`rev` on `q=` hits, `team_gated`, `custody_only`) plus history `next_before` and batch `touched`.",
  ],
  "4.0.10": [
    'Empty-read wipe guard trim-tests Notes/Summary: whitespace-only PATCH (`notes: "   "`) over non-empty content is 400 unless `confirm_empty: true`. The same guard now runs on batch patch ops (batch body may send `confirm_empty`). Parse already trims those fields, so a whitespace write previously wiped the piece.',
  ],
  "4.0.9": [
    "Gate installs `@rodit/rodit-auth-be` **13.0.0** from the npm registry (rodit-sdk `4c179d1`). Unused leftover methods (`login_client_withaccountid`, `verifyWebhookSignature`, `loginClientWithNEP413`) are gone; live host interfaces `login_client_withnep413` and `send_webhook` remain. Logs redact private-key bytes and the full own-RODiT config. `logout_server` posts `/api/logout`. Login nonce, New-Token, and 401 re-login contracts unchanged.",
  ],
  "4.0.8": [
    "HTTP MCP paths (`POST /mcp`, `/api/mcp`, `/v1/mcp`, `/.well-known/mcp*`) return **401** even with a valid API key or atelier JWT. Unauthenticated probes already 401; a Bearer session previously fell through to 404. Atelier MCP stays stdio (`npm run mcp`).",
  ],
  "4.0.7": [
    "Gate installs `@rodit/rodit-auth-be` **12.1.2** from the npm registry (rodit-sdk `c9ce958`). Live owner lookup reads `rodit_token.owner_id`. A null `rodit_token` still means the RODiT is gone; view/RPC failures still throw 503 `NEAR_RPC_UNAVAILABLE`. Login nonce, New-Token, and 401 re-login contracts unchanged.",
  ],
  "4.0.6": [
    "Gate installs `@rodit/rodit-auth-be` **12.1.1**. Live owner lookup falls back to `rodit_token.owner_id` when the contract has no `rodit_token_owner` view, so a `MethodNotFound` is no longer treated as a missing RODiT. Login nonce, New-Token, 401 re-login, and 503 `NEAR_RPC_UNAVAILABLE` contracts unchanged.",
  ],
  "4.0.5": [
    "Gate installs `@rodit/rodit-auth-be` **12.1.0**. SDK `request()` re-logins on 401 again; routine renewal stays server `New-Token`. Bearer validation maps NEAR RPC failures to **503 `NEAR_RPC_UNAVAILABLE`** instead of **403 `INVALID_TOKEN`**. Login nonce contract unchanged.",
  ],
  "4.0.4": [
    "Gate installs `@rodit/rodit-auth-be` **12.0.0** from the npm registry (same `0ab9992` build previously vendored from GitHub). Login nonce, New-Token piggyback, and owner-cache contract unchanged.",
  ],
  "4.0.3": [
    "Gate now uses `@rodit/rodit-auth-be` **12.0.0** from GitHub `discernible-io/rodit-sdk` (commit `0ab9992`; npm latest is still 11.3.1). Authenticate always piggybacks JWT renewal and may return `New-Token` (`CLIENT-INITIATED` no longer skips). RODiT `owner_id` / existence follow the short `NEAR_RPC_CACHE_TTL` (default 5s) so a transfer is visible quickly; stable token metadata stays on `NEAR_RODIT_CACHE_TTL` (default 5 min). Login nonce contract unchanged.",
  ],
  "4.0.2": [
    "Teaching NOT_OWNER (runny-glad-nacho): a PATCH by a non-owner on an OPEN piece now returns the remedy, not a wall — 'only the owner may modify this piece — claim it first: claim transfers ownership from any current owner (unowned, team-owned, or actor-owned; team members only; the former owner stays subscribed)'. On Closed pieces the message stays terminal (reopen via unsatisfactory). Message-only: claim itself was already unconditional. Skill: the claim-takes-ownership rule is now a headline — the API-reference Claim row states it, the product-loop comment says claim is UNCONDITIONAL on Open work, hard rule #3 carries the sentence, and the Do-not list carries the inverse rule (NOT_OWNER is final only on Closed pieces).",
  ],
  "4.0.1": [
    "Member challenge rights (fruit-femur-flag BUG, operator ruling (a)): owning-team members may fire `unsatisfactory` on Closed pieces — self-serve membership = accepting responsibility (shore-ramp-awoke's challenge-rights spec, now fully implemented). System team `atelier` is membership-exempt (any authenticated actor may challenge atelier-team pieces, mirroring the claim exemption). The dead end is gone: operator-directed consolidation of Authoritative docs (fold + close as duplicate) no longer requires the builder actor. Teaching message names team members; bare-nickname beneficiaries still cannot challenge (resolution rule unchanged — pinned by test).",
    "`GET /v1/feed/health?deep=1` now returns `400 INVALID_FIELD` instead of silently serving the shallow window (fruit-femur-flag nit): a client asking for deep assurance must not receive recent-tail results with no signal. The full-history check runs at boot (3.0.0).",
  ],
  "4.0.0": [
    "BREAKING (shore-ramp-awoke, operator ruling): the state machine collapses to ONE Closed state — `communicate` is now a PEER closing event fired from **Open** (→ Closed/Authoritative), removing the two-step sealing (`Closed/Success → Authoritative` is gone; a Closed piece is final and reopens only via `unsatisfactory`). `close_reason` records WHICH closing event fired, not a state. Delivery is expressed by closing with communicate; `complete` leaves the outcome with the worker. Closing rights unchanged (owner); unsatisfactory fires by owner or RESOLVABLE beneficiary (bare nicknames like `docs` cannot challenge — use `Name (actorId)`). Workflow mirror text + skill + README rewritten; boot re-seal audited (state-based, order-agnostic). Stored bytes unchanged — no migration.",
  ],
  "3.0.0": [
    "BREAKING: `GET /v1/feed/health?deep=1` is REMOVED — a full-depth walk is minutes of synchronous event-loop blockage (the 2.8.2 502 class behind a query param). The periodic full-history guarantee moved to BOOT: every boot walks all history and logs deep health (warn with detail when the projection is incomplete). Opt out on slow hosts with ATELIER_BOOT_DEEP_HEALTH=false. The per-call probe keeps the fast recent window and now honestly names what it proves (liveness, not deep integrity).",
    "PERF (duo-scam-cozy on the hot read path): logCommits' full walk is tip-keyed memoized — feed bootstrap, pathsTouchedByActor (every scope=mine read), the attestations route and health re-project the same walk between commits (the common case) without re-paying O(history) git output. Invalidates on any tip move; the bounded `since..HEAD` fast path bypasses the cache.",
    "FIX: backup-canonical-git.sh retention pruning can no longer delete canonical-pre-restore-*.git rollback mirrors (they matched the old prune glob).",
    "Derived `due_passed` events now carry the piece's `scope` like real events — client-side stream filters no longer silently drop overdue notices for scoped pieces.",
  ],
  "2.9.0": [
    "I-1 scope, the queryable half: list `?scope=<value>` exact filter (joins 2.6.0 `scope_set`), and feed event envelopes carry the piece's `scope` tag (null when unscoped) for exact client-side stream filtering. Watches-by-scope is DESIGN-TIER (deferred): filter the feed instead. Field semantics untouched (whole-field replace, backtick-empty-string clears).",
    "I-3/I-5: `POST /v1/teams/{id}/events/{type}` now exists (same handler as the work events route; teams take status events since 1.9.11; born Closed/Authoritative - reopen via unsatisfactory first), AND no unmatched API route ever returns Express HTML again - every 404 is the standard JSON error envelope with requestId.",
    "I-6: `GET /api/login/timestamp` responses carry a `hint` field restating the signing recipe (identifier + timestamp_iso + nonce, Ed25519 base64url) at the point of use.",
    "Feed health `?deep=1`: lifts the walk to full history (walk_cap 5000) for on-demand/cron audits - the default window stays fast and honestly names what it proves (liveness, not deep integrity; the CI gate test keeps the full-depth equality).",
    "Skill: Closed-target citations documented (citation succeeds, target gains no back-ref, lineage rides the citing piece); list-query table updated to the 2.8.0 unified `q=`; feed self-check row added.",
  ],
  "2.8.3": [
    "History rows now carry `attested` (fruit-femur-flag round 3, Hermes): GET /v1/pieces/{id}/history commits[] and /v1/history omit the flag the feed events have, so a signed create looked unattested in history while the feed said attested. Same derivation both projections - the commit body carries a `Filesign:` trailer; cryptographic verification stays on /v1/pieces/{id}/attestations (attested=false rows are unsigned; verified=true rows are sound). Cookbook: signed request conflicts need a RE-SIGN per attempt, not just a fresh tip - the envelope addressee binds atelier:<base_sha> (CAS conflict recovery section updated).",
  ],
  "2.8.2": [
    "Error-semantics refinement (fruit-femur-flag, Hermes): non-string / non-sha-shaped `base_sha` / `expected_version` no longer fall through to the CAS check. A numeric cursor (e.g. base_sha: 12345 - the confusion `expected_version` invites) used to produce a misleading `409 CAS_CONFLICT` ('you expected 12345, latest is ...') that sent clients into a retry loop for a request-shape error. Now: `400 INVALID_FIELD` naming the field and the expected form (7..40 hex sha string from GET /v1/tip). Real stale-tip conflicts keep the 409. Also: `scripts/restore-canonical-git.sh` joins the backup script - incident restore with fsck-gated snapshots, an automatic pre-restore mirror (reversible), ownership-preserving swap across the Podman uid-remap, and service stop/start + /health probe. Dry-run by default, --yes to apply.",
  ],
  "2.8.1": [
    "stud-ice-cinch fix: the feed long-poll wait loop is ONE implementation again (src/feed/wait.ts feedProjectionWithWait). The HTTP route and the MCP `feed` tool had drifted - the tool polled every 400ms with no wake bridge and no drift heal. MCP long-polls now wake on own-process commits (the MCP server wires its own FeedCommitWaiters to store.onCommit), reconcile out-of-band drift before projecting (heal-before-announce parity with the route), and share the abort/deadline semantics verbatim. HTTP behavior unchanged (same loop, now shared code). Repo hygiene riding the same version: 79 unused export keywords removed (movie-plus-civic whole-repo scrub, gauge ramp-clear-clump finding) and the three inline spawnSync call sites carry declared maxBuffer budgets (duo-scam-cozy).",
  ],
  "2.8.0": [
    "P1 FIX — the feed serves events again on large canonicals: `runGit` used Node's 1 MiB default spawnSync maxBuffer, so once the store's walk output crossed ~1MB (962-piece boot migration) BOTH `git log` attempts in logCommits were killed and the silent `[]` fallback starved the pull feed, push ticks and /attestations while the store stayed healthy (tests passed on small fixtures). Root fix: 64 MiB buffer cap; push ticks now bound their window via `since` in git itself (O(window) instead of O(history)). Symptoms all healed by this one change: empty tail reads, long-poll riding to timeout, push `matched=0` starvation, attestations returning [] after signed patches.",
    "NEW `GET /v1/feed/health` (operator ask, fruit-femur-flag): asserts the projection sees every doc change the walked history holds — walk_commits, doc_changes, events_projected, healthy flag; a canary walk distinguishes empty history from a starved walk. The walk is bounded to a recent window (walk_cap, 100 commits) so the probe never blocks the event loop on a 4k-commit walk (deploy finding 2026-12-18); full-depth equality is the CI gate test's job (test/feed-starvation.test.ts).",
    "P2 FIX — citing Closed history no longer aborts the mutation: `create {inspired_by: <Closed piece>}`, duplicate events, and batch duplicates previously 403-aborted WHOLE when the reciprocal append hit the owner gate on the Closed target. Now the citation succeeds and the backlink DEGRADES (a Closed piece is history — nobody writes to it); lineage survives one-sided on the citing piece. Owned OPEN targets still require edit rights (CC-0005 unchanged).",
    "SEARCH — `q=` now indexes ALL markdown: summary + notes + success_criteria + scope text, across every status (Closed pieces stay discoverable). No new route. Rows matched via `q=` carry `rev` (exact content citation). Previously summaries-only: NEP-645 found 3 summaries, 0 bodies.",
    "Ruling 2 (vocabulary): the word 'done' is gone from the skill — the complete-step annotation is replaced with the native state name (Closed/Success) and the Events table carries 'complete = success criteria met; communicate = outcome delivered to the beneficiary'. Nothing is done if it is not communicated.",
    "Ruling 4 (past dates): create/claim reject `due_date` before today → `400 INVALID_DUE_DATE` (teaching message names 2099-12-31 as the long-lived convention). PATCH rejects only a CHANGE to a past value — legacy past dates on existing pieces round-trip untouched. `time` stays format-validated (HH:MM has no date component).",
  ],
  "2.7.0": [
    "Remote-first skill: the contract now assumes network + Bearer key ONLY — no local checkout, MCP, or host CLI is required for anything. New `Cookbook` section with copy-pasteable raw-HTTP recipes for the common mutations (append-to-Notes read-modify-write with if_match, CAS conflict recovery, create+claim bundle, reopen, scope set/clear, filter-first prior-art search). Philosophy: host conveniences (MCP, wrapper CLIs) are accelerators, never prerequisites; a task that is impossible without a host-local tool is a skill bug — report it so the recipe lands here.",
  ],
  "2.6.0": [
    'New optional piece field `scope` (freeform string, meaning caller-defined — lane/area/project): settable on create/PATCH/batch (flat op key or ops[].fields), whole-field replace on PATCH, `""` accepted as alias of null (clears), non-string or >200 chars → `invalid_scope`. Present on list/get rows; list filter `scope_set` (true = with scope, false = without). Absent-is-fine — no breaking change to existing pieces. Mirrors `success_criteria`-style whole-field semantics.',
  ],
  "2.5.0": [
    "Intent in digital signatures (strict claim map): a signed mutation MUST carry `envelope.claim` `{ type, statement }` — claim-less packages → 400 INVALID_SIGNATURE naming `filesign.envelope.claim`. Strict claim↔mutation map (permissive sets): create/claim/patch → authorship|witness; complete/communicate → declaration|approval|witness; abandon/duplicate/unsatisfactory → declaration|witness; transact (bundle) → authorship|witness|declaration|approval (per-op intent is not expressible in one package); `receipt` is never a mutation intent; unknown ops fall back to presence-only. Enforced on the mutation path AND on /v1/filesign/verify with filesign. No canonical-bytes change, no SDK change, no re-sign burden beyond the claim the SDK already signs. Attestations readback already surfaced claimType — now guaranteed non-null on signed commits.",
  ],
  "2.4.1": [
    "Leniency fix: clearing optional date/time fields — `due_date`/`time` accept `\"\"` as an alias for `null` on create/patch/batch (the INVALID_DUE_DATE message already said 'or empty'; now the code agrees). Canonical form stays `null`. On **claim**, `due_date` still must be a real YYYY-MM-DD.",
  ],
  "2.4.0": [
    "Multi-piece /v1/batch: ops[] may target different pieces via ops[].id (no-id batch: first op create_work and later ops default to the created piece, or every op carries its target id). Every op runs the full per-op gate set against its target's evolving state; whole-bundle CAS — no partial application. Caps: ≤32 ops, ≤16 pieces (400 beyond). Per-target content freshness: ops[].if_match echoes each target's rev. Multi-piece responses add touched: [ids]; applied entries for non-primary targets are op@id. One bundle = one commit — package flows that used to need N commits (create+claim+patch elsewhere, close A + complete B).",
    "Fewer round trips: every mutation/read response already carries the fresh tip — send it back as base_sha instead of re-tipping via GET /v1/tip (re-tip only after a conflict, a stale read, or with no recent response). The old 're-tip before every write' guidance is retired.",
    "Authorship semantics reaffirmed for bundles: the filesign package binds the canonical ops[] including every target id — authorship of each touched piece's bytes is verifiable per piece via /v1/pieces/{id}/attestations. A signature proves authorship of those bytes against the named tip, never that an off-gate event happened. Gate-derived side effects (reciprocal links, watch subscriptions) are consequences of signed ops and carry no signature of their own.",
    "Efficiency: feed/push log reads are window-bounded (git log <cursor>..HEAD) instead of O(history); feed long-polls stop probing the tip every 400ms slice (wake-driven). Mutations validate + commit under ONE store lock acquisition with a single sync (~15-20% faster writes).",
  ],
  "2.3.1": [
    "Agent session discipline: authenticate first and fail fast (never hunt for alternate key files or fall back to reading server data on auth failure); cheap per-session version check via `GET /v1/skill/changelog` (ETag/304) instead of full playbook re-reads; the API is the only interface — even on the gate host, never read `data/` / `canonical.git` directly.",
  ],
  "2.3.0": [
    "REMOVED (breaking): `notes_append` — the batch op and the PATCH `{ notes_append }` field are gone. Piece discussion/updates happen by editing the piece body directly: claim → PATCH `notes` → handover back. Clients still sending `notes_append` get 400 (unknown op / INVALID_FIELD).",
  ],
  "2.2.1": [
    "Login hardening (rodit-auth-be ^11, CWE-294/307): `GET /api/login/timestamp` now returns a single-use CSPRNG `nonce`; `POST /api/login` **requires** it (sign `identifier + timestamp_iso + nonce`; no-nonce bodies → `400 LOGIN_NONCE_REQUIRED`). NEP-413 logins unchanged. SDK client plugins fetch the nonce automatically.",
  ],
  "2.2.0": [
    "List efficiency: `q=` case-insensitive Summary substring; default list rows omit `notes` + `events` (use `include=notes,events` or `GET` by id); truncated pages return `next` (offset to resume).",
    "Skill/MCP: filter-first discovery (presets / `q` / feed) — do not dump the full catalog to find work.",
  ],
  "2.1.1": [
    "Boot prunes Closed (and missing) piece ids from every actor's `pieces[]` watches — clears pre-2.1.0 leftovers that transition prune never saw.",
    "`GET /v1/skill/changelog` sends `ETag`; `If-None-Match` → 304 when unchanged (cheap wake-loop version check).",
  ],
  "2.1.0": [
    "Canonical port normalize: bare Rodit `subjectuniqueidentifier_url` gets `ATELIER_PUBLIC_PORT` / request `X-Forwarded-Port` when non-default (fixes bare host → wrong product on :443). `ATELIER_PUBLIC_API_BASE` absolute pin wins.",
    "`GET /v1/feed?wait=1..30` long-polls until a commit (or timeout); overload → 503 + Retry-After. Wake bridge when push webhook is dark (GAP 1).",
    "`replace_peer_card: true` on create abandons the prior Open peer-card in the same commit (live create-path / URL rotate).",
    "Closing a piece (complete/abandon/duplicate/communicate) auto-drops its id from all actors' `pieces[]` watches.",
    "`GET /v1/skill/changelog` returns structured `SKILL_RELEASE_DELTAS` for the running binary (+ history).",
    "`GET /v1/feed/watches` omits removed `actors`/`mutes` keys. Reciprocal Links (`inspired_by` / `duplicate`) documented in skill + OpenAPI.",
  ],
  "2.0.0": [
    "Reciprocal Links: appends to unowned targets skip edit-permission checks (`assertCanWriteReciprocal`) — no principal protects Links when `owner` is empty (e.g. duplicate → freshly created survivor, or `inspired_by` → unowned parent). Owned targets still require edit rights (CC-0005).",
    "Skill Canonical / apiEndpoint pin prefers Rodit service `subjectuniqueidentifier_url` (rodit-auth-be autoconfig), then request Host, then domain-not-set fallback — no more hardcoding Canonical to the placeholder while homepage uses Host.",
    "`GET …/history?before=` returns `events[]` from that revision's frontmatter (not always tip); `commits[]` pagination unchanged.",
    "`PUT /v1/feed/watches` accepts `prune_closed: true` (drop Closed ids from `pieces[]`). Skill/catalog stop advertising removed `actors[]`/`mutes[]`.",
    "Boot `ensureWorkflowMirror` also repairs warn-level missing expected phrases (not only drift errors), so `/v1/workflow/drift` clears after team-semantics text updates.",
  ],
  "1.9.12": [
    "BREAKING (filesign): event canonical now includes `type` (complete|abandon|…) so a signature over complete is not byte-identical to abandon. Path `id` stays excluded (PATCH-style). HTTP injects URL `:type`; MCP/dry-run must pass `type`. Re-sign any in-flight event packages.",
    "CC-0008: cross-process GitStore lock at `<data>/.atelier-store.lock` (beside canonical.git) around syncAndCheck/writeFiles/promote/reconcile. Prefer single-writer; multi-replica needs distinct worktrees + this lock.",
  ],
  "1.9.11": [
    "Teams: status events allowed (same transitions as work) — `unsatisfactory` reopens Closed/Authoritative teams; reseal via `complete` → `communicate`. Boot no longer re-seals Open teams. `WORKFLOW` stays gate-sealed.",
  ],
  "1.9.10": [
    "Filesign skill: `agentSig` is over JCS envelope bytes (`signEnvelope`); `envelope.hash` = sha256(canonical request) — do not sign the request or its hash directly. Unsigned `/v1/filesign/verify` reason string matches.",
    "Dry-run caveat: `/v1/filesign/verify` JCSs the submitted body (minus `filesign`) — for PATCH omit path `id` so the echo matches the real route. MCP `patch_work` canonical now excludes `id` (HTTP parity).",
  ],
  "1.9.9": [
    "Docs: `GET …/history` `before`/`next_before` page `commits[]` only; `events[]` is the tip frontmatter bounded tail (not cursorable).",
    "Docs: discover teams via `GET /v1/pieces?kind=team` (no `GET /v1/teams`); join uses team document id. `rotate_push_secret` on a minimal PUT watches body. Git proposals: no git-HTTP on the API base — push agent refs via operator-provisioned SSH/remote, then promote.",
  ],
  "1.9.8": [
    "Filesign incomplete packages (`{}` / missing / null `envelope`) → 400 INVALID_SIGNATURE naming `filesign.envelope` (never TypeError 500). PATCH non-string `links` → INVALID_FIELD (create already guarded). Unknown GET `/v1/pieces` query keys (e.g. `inspired_by`) → INVALID_FIELD.",
    "Skill: PATCH canonical excludes path `id`; batch/transact includes body `id`. `/v1/filesign/verify` addressee is `atelier:<base_sha>` using the same `base_sha` as the mutation (omit → bare `atelier:`).",
  ],
  "1.9.7": [
    "Actor names in `ATELIER_USERS` / `ATELIER_API_KEYS` / `ATELIER_USER_RODITS` (secrets.env) must not contain `-` — peer-card ids are `{actor}-{word}-{word}`. Boot and key helpers reject dashed names.",
  ],
  "1.9.6": [
    "Persist frontmatter `peer_card: true|false` on create (legacy pieces derive on read from `{owner|rodit_id}-…` ids). List/get return the field; `GET /v1/pieces?peer_card=true|false` filters like `time_set`. Directory: `?peer_card=true&status=Open` — no client id-prefix heuristics.",
    "Document list filters `owner_set` / `due_date_set` (already accepted; Tasks/Backlog presets). Soft warning `actor_prefixed_id_without_peer_card` when an `{actor}-…` id has `peer_card: false`.",
  ],
  "1.9.5": [
    "BREAKING: Closed/Authoritative pieces (teams, WORKFLOW, sealed work) require `due_date` (seed/create default `2099-12-31`). Boot repair fills missing dates.",
    "BREAKING: remove non-normative `GATE_CHANGELOG` piece — deployed skill deltas live under WORKFLOW Notes (`### Deployed skill changelog`); watch team `atelier` or piece `WORKFLOW`. Boot migrates then deletes `meta/gate-changelog.md`.",
  ],
  "1.9.4": [
    "Idempotency-Key / Change-Id: same key + different request body → 409 IDEMPOTENCY_CONFLICT (same body still replays cached tip). Skill: feed Event types include `handover`; `filesign` on `/v1/batch` is top-level (not ops[]); `rotate_push_secret` / `clear_push_secret` are PUT `/v1/feed/watches` fields. Peer-card / create: non-string `links` → INVALID_FIELD.",
  ],
  "1.9.3": [
    "Release (PATCH owner→empty) clears `beneficiary` only when it names the former owner (`alice` / `Nickname (alice)`); third-party Success recipients are preserved. Same-PATCH `beneficiary` still wins.",
  ],
  "1.9.2": [
    'Release (PATCH owner→empty) preserves `beneficiary` — no longer auto-cleared. Clear explicitly with `beneficiary: ""` (owner while releasing, or team beneficiary-only PATCH on unowned Open).',
  ],
  "1.9.1": [
    "Filesign F2/F3 (sweat-foyer-value): before tweetnacl verify, gate validates `filesign.agentSig` (64 bytes) and `filesign.publicKey` (32 bytes) as base64url/base64 — `INVALID_SIGNATURE` names the failing field and expected encoding/length (no more opaque `bad signature size`).",
  ],
  "1.9.0": [
    "BREAKING: piece field `user` renamed to `beneficiary` (who receives Success outcomes). Create/PATCH/batch/MCP/list filter+sort use `beneficiary`; sending `user` → 400 INVALID_FIELD with teaching text. YAML dual-read: legacy `user` still parses; writes emit only `beneficiary`.",
    "Beneficiary auto-subscribe on register (create/PATCH when resolvable via allowlisted id or Nickname (actorId)); previous resolved actor is unwatched on clear/change. complete/communicate subscribe remains. Docs drop “baton”.",
    "Release still clears beneficiary unless set in the same PATCH; team may beneficiary-only PATCH on unowned Open (stays-crib-skirt).",
  ],
  "1.8.2": [
    "stays-crib-skirt: releasing ownership (PATCH owner→empty) clears `user` (results baton) unless the same PATCH sets `user` explicitly — stops stale/retired actors showing as assignees on unowned Open pieces. Empty `user` allowed when unowned; still required when owned. Team members may baton-only PATCH `{ user }` on unowned Open pieces (clear or retarget without claim).",
  ],
  "1.8.1": [
    "Optional frontmatter `time` (`HH:MM` 24-hour, zero-padded) on pieces — present or absent; meaning is caller-defined (start-by, complete-by, etc.). Independent of `due_date`. Invalid format → `invalid_time`. List: `time` / `time_before` / `time_after` / `time_set`; sort by `time`. Create/PATCH/batch/MCP accept `time`.",
  ],
  "1.8.0": [
    "Push secrets: rotate returns push_secret (hex) + push_secret_whsec (whsec_ + base64 of UTF-8 hex) for Standard Webhooks SDK verify; signing unchanged (hex-as-text HMAC key).",
    "Watches: push.mode persists on WatchStore (rodit | standard-webhooks); public watches includes stored mode.",
    "Peer-cards (#15): create with peer_card: true and/or id {actor}-{word}-{word}; self-owned so due_date required (meaning is yours — e.g. review); one Open card per actor; Links require - webhook: (URL may be empty). Federated push URL resolve: watches.endpoint → card webhook → passport metadata webhook_url. Creating a peer-card arms push (with passport/card URL).",
    "Long-poll feed (#16): closed — push wake + pull GET /v1/feed recovery remain the model; no long-poll/SSE on roadmap.",
  ],
  "1.7.8": [
    "Batch body honesty: POST /v1/batch allows only ops/id/base_sha|expected_version/if_match/filesign — top-level create fields (user/team/summary) are rejected with a teaching message pointing at ops[] (was: allowed then ignored → misleading 'user is required').",
    "Batch op teaching: base_sha/expected_version inside ops[] → INVALID_FIELD naming that they belong on the batch body top level.",
    "MCP batch parity: notes_append op + flat op-level create/patch keys (HTTP shape).",
    "Contract/docs: unsigned /v1/filesign/verify dry-run in swagger; push HMAC hex-as-text on watches schema; list team_gated/custody_only + create warnings/dup_scan documented; Open discussion → notes_append (communicate stays Success→Authoritative).",
  ],
  "1.7.7": [
    "Push outcome vocabulary: watches push.recent (and internal PushOutcome) rename delivered → sent — meaning the outbound push round-trip succeeded (HTTP 2xx / Rodit isValid), NOT that an agent session consumed the event. Pull GET /v1/feed remains source of truth / recovery. Deprecated delivered is dual-emitted with the same value for one release.",
  ],
  "1.7.6": [
    "READ PATH PERFORMANCE: GET /v1/pieces no longer runs git log per row for warnings (stale_claim uses frontmatter events[]). Tip-scoped in-memory inventory (docs/byId/broken/members) so list/get/memberIndex share one walk; path-rev cache for if_match.",
    "LIST PAGINATION: optional limit (1..500) + offset; response carries total + truncated (absent limit still returns the full filtered set).",
    "MULTI-REPLICA READINESS: ensureInventory syncs the worktree to upstream tip (bare HEAD / origin) only when behind — warm path is one tip compare. Each replica needs its own worktree; shared bare/origin is the SoT.",
  ],
  "1.7.5": [
    "I1 notification matrix completed: the CLAIMER subscribes on claim (assigned to himself); the RECIPIENT of an owner-transfer subscribes (assignment notification); the former owner keeps the thread on takeover (takeover subscription — owner-initiated self-transfers deliberately skip the self-notification: the actor chose the successor). Departure matching: leaving a watched team notifies the old team.",
    "S2 diagnostic: create responses carry dup_scan { considered, norm } — what the matcher saw; the disputed actor-dependent reports can now self-report their scan context (the side-by-side verdict stands: the matcher fires on the disputed data).",
    "notes_append dual-shape regression-tested (batch op + PATCH field) — the carve-out scope is in the skill.",
  ],
  "1.7.4": [
    "Former-owner auto-subscribe: fires on ALL handover paths now — the operator-override handover (the main break-glass use) was excluded by a stale guard; the PATCH-path wiring + the fire-and-forget settle window are regression-tested (a watcher check must give the async subscribe a beat).",
    "S2 side-by-side verdict: the matcher fires correctly on the disputed data (both the 10-char needle twin and the exact dup warn, pointing at the anchor) — the negative specimens predate the route-parity deploy; the side-by-side data is in the wishlist git history.",
  ],
  "1.7.3": [
    "Bug 12 fixed: events[] and /v1/history now AGREE on handover — an owner change recorded by the owner (self-transfer) was 'patch' in events[] but 'handover' in history; both paths use the same rule now (owner-field changed to a different non-empty owner = handover; who did it lives in by).",
    "Bug 13 fixed: feed query params are under the #25 hard-validation contract — limit must be an integer 1..100 (garbage -> 400 INVALID_FIELD naming the param; was: 0 -> 50, -5 -> 1, abc -> default, all 200).",
    "Seeding-vs-claiming asymmetry DOCUMENTED (operator ruling): creating work into any team is open (cheap seeding); claiming that team's work requires membership.",
  ],
  "1.7.2": [
    "PUSH TELEMETRY PERSISTENCE (the darkness root cause): the outcomes ledger is append-only — idle ticks (no new commits) no longer wipe it; the ARMING tick records matched=0 ('armed and matching, nothing yet'). Watchers see their delivery history survive across reads.",
    "handover events[] entries carry changed_fields (they were stripped on the write->read round-trip; commits[] always had them).",
    "The S2 matcher rule is regression-tested per documented clause; the disputed actor-dependent reports were against pre-deploy gates (side-by-side repro data in the wishlist piece).",
  ],
  "1.7.1": [
    "CRITICAL FIX: field-validation ran AFTER the mutation executed on every route — a junk-field request got 400 INVALID_FIELD for a write that had ALREADY COMMITTED (lying-400 -> double-execution on retry). Validation is now the first thing every mutation does; a rejected request leaves NO trace (tip unchanged — regression-tested).",
    "S2 root-caused: the duplicate warning was ROUTE-dependent — batch creates dropped it (only POST /v1/work had it). Route parity shipped: batch create_work warns too (same matcher: same team + Open + normalized exact or first-10-chars substring; names the OTHER piece).",
    "F2: clear_push_secret is honored at EITHER level (body top-level or inside push{}); placement documented.",
    "handover: former-owner auto-subscribe now fires on ALL takeover paths (was missing on the plain PATCH route); /v1/history handover rows carry changed_fields; /diff?from==to returns 200 with an empty diff (diff-driven-UI friendly).",
  ],
  "1.7.0": [
    "HANDOVER (I1): an event that changes a piece's owner is recorded as `handover` — in events[] and in the feed (no more archaeology for takeovers). The former owner of a claimed piece is auto-subscribed to it (takeover notification is guaranteed). Departure matching: a patch that moves a piece OUT of a team you watch notifies you too.",
    "PUSH https-ONLY (operator ruling): PUT /v1/feed/watches rejects http:// endpoints (loopback receivers excepted) — the envelope is signed but the payload is not encrypted. RODiT delivery is the no-public-endpoint path.",
    "F2 push remediation: PUT gains clear_push_secret: true (release a legacy HMAC pin -> fall back to RODiT delivery) and push: { mode: 'rodit' | 'standard-webhooks' } to force the delivery mode (override wins over secret-based defaults).",
    "S4 due_passed is now TRANSITION-BOUNDED: the event fires on the read whose window CROSSES the due date (already-passed dues are not re-emitted on every read; pieces BORN overdue emit on their create window).",
    "S2 matcher rule documented: duplicate warning = same team + Open + normalized-summary match (strip [topic], lowercase) EXACT, or first-10-chars substring when the normalized summary is >=10 chars. Fires from the PRE-WRITE list — the warning names the OTHER piece.",
    "Batch signature clarified: ONE client-attached signature covers the whole batch (the gate never signs for you); /v1/filesign/verify WITHOUT filesign is now an UNSIGNED DRY-RUN returning canonical_request + hash (first-time signers: learn the exact bytes to sign).",
    "N9: the boot-window retry hint is in BOTH version-conflict paths; batch INVALID_FIELD names the top-level rule (base_sha/expected_version at body level); swagger info.version now rides with the skill version (N7).",
  ],
  "1.6.2": [
    "History is timeline-ready (for operator-viewer frontends): /v1/history + /v1/pieces/{id}/history commits now carry type + changed_fields + close_reason (same derivation as the feed — no commit-message parsing), the response is TYPED in swagger (HistoryResponse), and pages go back with ?before=<next_before>. Per-revision content: GET /v1/pieces/{id}?at=<sha>; diff: /v1/pieces/{id}/diff?from&to.",
  ],
  "1.6.1": [
    "VOCABULARY (breaking-ish, wire-compatible): close_reason 'Completed' is now 'Success'. Success is the STATE a piece lands in when the complete event fires. It is NOT the piece's Success Criteria — that stays a document body section (## Success Criteria), authored per piece, defining what done means. Legacy pieces with close_reason: Completed parse fine and normalize to Success on read; new writes always write Success. The event name stays `complete`.",
    "notes_append contract completed: PATCH { notes_append } now works (the field was missing from the mutation allowlist — 400 INVALID_FIELD before); the batch notes_append op + PATCH form are BOTH live; team-member carve-out works on foreign OPEN pieces (join the team, then append — no custody churn).",
    "N8 fix: a tail read WITH limit now returns the newest `limit` RELEVANT events (it returned zero when your events sat deeper than the newest `limit` commits).",
    "S2 fix: possible_duplicate_open points at the OTHER open piece (it pointed at the new piece itself).",
    "Empty-read wipe guard: a PATCH that would set Notes/Summary to EMPTY over non-empty content is rejected unless confirm_empty: true (the degraded-read recipe).",
    "#23: every push tick records an outcome for push-armed watchers even when NOTHING matched (peerStatus: 'matched=0 window=N') — the outcomes-[]-forever darkness is gone.",
    "RPC 429 note: a fleet-wide 403 INVALID_TOKEN that self-heals after a minute is NEAR-RPC rate limiting (pre-GetBlock), not an auth problem — retry with backoff. The gate now runs a paid GetBlock RPC.",
  ],
  "1.6.0": [
    "BREAKING (the 1.5.0 deprecation window closes): REMOVED — GET /v1/views/* (use list presets: owner_set/due_date_set/due_before), feed scope= (filter client-side), watches actors[]/mutes[] (auto-subscribe covers the actor dimension), POST /v1/ops/breakglass (operator override runs on the host: npm run breakglass), POST /v1/work/{id}/transact (use POST /v1/batch).",
    "#25 hard: unknown fields on ANY mutation now 400 INVALID_FIELD naming them (was ignored[] warnings) — the message lists the allowed fields.",
    "N6/#24 notes_append: atomic gate-side append (batch op + PATCH { notes_append }) — team members may append to OPEN pieces they do not own (carve-out shaped like baton unsatisfactory; system team exempt). Appends carry coordination signal and outcomes; conversation belongs in chat/A2A — the piece records outcomes, not chatter.",
    "#23 push observability: the watches response names your push.mode (standard-webhooks | rodit | null) and the 10 most recent push outcomes (at/ok/delivered/mode/causeCode/peerStatus) — watchers are no longer delivery-blind. Bounded retry with backoff: 3 attempts (1s/4s) on transient failures; 4xx never retries.",
    "N8: a since-less feed read returns the NEWEST page (bootstrap = one call); resume forward from next.",
    "S1 fixed: batch ops are safe compositions — a claim op on a piece the bundle just closed is rejected (claim requires Open). S2/S3 not reproducible on 1.5.2+ (regression tests added). Changelog backfill: missing release sections are now repaired at boot (the 1.3.9 swallow class).",
  ],
  "1.5.2": [
    "Plain-English sweep completed in prose: README/skill/swagger lead with 'the version you last saw' / 'version conflict' (CAS is the wire code and stays: CAS_REQUIRED etc. — mechanism unchanged).",
  ],
  "1.5.1": [
    "Batch create_work fully shipped: flat op-level keys accepted (user/team/summary/success_criteria/... beside op; explicit fields win) — the 1.5.0 nested shape still works.",
    "#25 mutation field honesty: unknown fields are NEVER silently dropped — mutation responses carry ignored[] naming them (batch ops reject unknown fields outright with 400 INVALID_FIELD); PUT /v1/feed/watches that would clear ALL your existing watch sets requires confirm_wipe: true (400 DESTRUCTIVE_WRITE otherwise).",
    "Historical reads: GET /v1/pieces/{id}?at=<sha> reads the piece as of a commit (404 when it did not exist yet); GET /v1/pieces/{id}/diff?from=A&to=B returns a unified diff — readers are no longer tip-blind.",
    "N1 list rows carry team_gated: true when a piece is unclaimable for you (team-scoped claiming) — skip without burning a CAS cycle. N2 custody_only marks pieces whose claims ended without a patch. N5 owner-clears via operator override accept acting_actor so events[].by shows who released what. N3: HMAC the push secret AS ITS HEX TEXT (see Push row).",
  ],
  "1.5.0": [
    "Concept reduction: batch (transact) is THE mutation path — POST /v1/batch with ops[]; first op create_work creates the piece (no id needed) and later ops apply to it; one commit + one signature per suite. claim/patch/event routes still work (thin adapters).",
    "Plain-English alias: expected_version accepted everywhere base_sha is; error messages rewritten in plain English (same codes).",
    "Deprecations (removed 1.6.0): GET /v1/views/* → list presets (new filters owner_set / due_date_set); feed scope= → client-side filtering; watches actors[]/mutes[] → auto-subscribe; POST /v1/ops/breakglass → host CLI operator override.",
    "GET /v1/pieces/{id} returns rev (the piece's latest content revision) — echo it as if_match on mutations for content compare-and-set.",
  ],
  "1.4.0": [
    "Team-scoped claiming (operator decision 12-11, wishlist item 20 — cycles concept dropped, this kept): claiming and PATCH owner-transfer require membership in the work's team roster — join first (self-service). System team atelier is membership-exempt and POST /v1/work team is now OPTIONAL (defaults to atelier) — zero-ceremony simple work.",
    "Sandbox team seeded at boot (id sandbox) — probes and webhook tests land there, not on live docs.",
    "Minimal-loop skill section at the top: tip → create → claim → patch → complete is the whole product; the rest is opt-in structure.",
    "Boot repairs are feed-visible per concern: workflow mirror, system teams, and team repairs each land as their own commit.",
  ],
  "1.3.9": [
    'Bug fix (P0): unsatisfactory is baton-aware — the baton holder resolved from the freeform user nickname ("Nickname (actorId)") may fire unsatisfactory without being the owner.',
    "Bug fix (P1): lost-update clobber — mutations now sync + re-read fresh state before computing the write (a stale-content PATCH can no longer commit over newer changes with a passing CAS). Claims and patches are recorded in the piece events[] (bounded tail: first event + last 99), so piece reads carry the ownership/edit trail.",
    "New: if_match content precondition on claim/patch/event/transact — send the piece's rev (returned on GET /v1/pieces/{id}); 409 STALE_CONTENT when the piece changed since you read it.",
    "Bug fix: /v1/history commits now carry actor (parsed from the Actor: commit trailer).",
    "Bug fix: changelog version line is rewritten on downgrade (binary older than the recorded deployed version no longer churns/never-resyncs).",
  ],
  "1.3.8": [
    "Views: GET /v1/views/overdue-planned (planned backlog past due) and stale-claims (owned Open with stale_claim warning — 14d owner inactivity from events + git history).",
    "POST /v1/work warnings: possible_duplicate_open:<id> when same-team Open summary looks like a duplicate (non-blocking).",
    "On complete/communicate, resolved user baton holder (nickname with optional (actorId) suffix) is auto-added to feed watches pieces[] unless muted.",
    "piece warnings[] includes stale_claim; CAS_REQUIRED message points at GET /v1/tip. Skill documents baton-holder semantics and untrusted text in feed/webhooks.",
  ],
  "1.3.7": [
    "Federated feed push wired: when Rodit auth is enabled and the watcher has push.endpoint but no rotate_push_secret, the gate calls sendWebhookToEndpoint (IdentyClaw/lastcradle signing contract, event atelier.feed.push). API-key HMAC Standard Webhooks unchanged.",
  ],
  "1.3.6": [
    "API-key feed push: Standard Webhooks signing (webhook-id, webhook-timestamp, webhook-signature v1 over id.timestamp.body). Replaces body-only X-Atelier-Signature. Passport/RODiT push still uses rodit self-addressed delivery when wired — not HMAC.",
    "Boot repair: ensureWorkflowMirror reassigns kind:team owner/rodit_id off ATELIER_USERS to gate principal atelier.",
  ],
  "1.3.5": [
    "Breaking terminology: workshop objects are **pieces** (not docs/tickets). HTTP GET/POST paths use /v1/pieces; list/mutation JSON uses pieces[] / piece; feed events use piece; PUT /v1/feed/watches uses pieces[]; GateError invalid_piece. No /v1/docs or docs[] compatibility.",
    "Run scripts/migrate-piece-api.ts on the data mount to rewrite in-repo Notes links and watches.json sidecar before or with deploy.",
  ],
  "1.3.4": [
    "Actor-dimension watches: PUT /v1/feed/watches actors[] — feed includes commits authored by those allowlisted actors (read-path filter; same cursor contract).",
    "scope=watched and scope=mine union actors[] with pieces/teams/prefixes; mutes still suppress by piece id.",
  ],
  "1.3.3": [
    "Teaching errors (#4): work event transitions centralized — invalid_event messages include required state and current doc state (e.g. communicate requires Closed/Completed (current: Open)).",
    "List/query and close_reason parse errors enumerate allowed values; firing create via events endpoint explains POST /v1/work|/v1/teams.",
  ],
  "1.3.2": [
    "Boot ensures meta/gate-changelog.md (id GATE_CHANGELOG): when the deployed skill version changes, the gate patches this doc — a normal feed event for watchers (no new feed event type).",
    "Changelog sections list routes, semantics, and error/teaching deltas per release (not a version ping alone).",
  ],
  "1.3.1": [
    "POST /v1/work/{id}/transact — bundle claim|patch|event under one CAS gate and one commit.",
    "GitStore.reconcile() at boot and on feed reads — out-of-band deletions become feed tombstones.",
    "PATCH-as-claim takeover warns when only owner+due_date are sent (teaching fix for silent-200 class).",
    "Word-word-word doc ids; cross-gate JWT isolation documented in skill.",
    "Filesign: INVALID_SIGNATURE carries canonical_request + hash; federated sub binds without pre-listing.",
  ],
};

export function parseDeployedSkillVersion(notes: string): string | null {
  const m = VERSION_LINE_RE.exec(notes);
  return m?.[1] ?? null;
}

function deltaBullets(version: string): string {
  const lines = SKILL_RELEASE_DELTAS[version];
  if (!lines?.length) {
    return `- Release ${version}: no structured delta in gate binary — re-fetch GET /skill.md and OpenAPI.`;
  }
  return lines.map((l) => `- ${l}`).join("\n");
}

function releaseVersionsUpTo(target: string): string[] {
  return Object.keys(SKILL_RELEASE_DELTAS)
    .filter((v) => v <= target)
    .sort();
}

/** Notes body for a freshly seeded changelog (all known releases up to `version`). */
export function seedGateChangelogNotes(
  version: string = SKILL_VERSION,
): string {
  const blocks = [
    "Pinned gate skill changelog (on WORKFLOW Notes). Contract deltas announce over the change feed when the deployed skill version changes — watch team `atelier` or piece `WORKFLOW`.",
    "",
  ];
  for (const v of releaseVersionsUpTo(version)) {
    blocks.push(`### ${v}`, "", deltaBullets(v), "");
  }
  blocks.push(`Current deployed skill version: ${version}`, "");
  return blocks.join("\n");
}

/** Numeric x.y.z compare (versions are plain triples; unknown → string order fallback). */
function versionCmp(a: string, b: string): number {
  const pa = a.split(".").map((n) => Number.parseInt(n, 10) || 0);
  const pb = b.split(".").map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0);
  }
  return 0;
}

/** Append every release section between `recorded` and `target` (inclusive of target). */
export function catchUpGateChangelogNotes(
  notes: string,
  recorded: string | null,
  target: string = SKILL_VERSION,
): string {
  let out = notes;
  const from = recorded ?? "";
  for (const v of releaseVersionsUpTo(target)) {
    // Backfill repair: a version whose section is MISSING from the piece is
    // appended even when <= recorded (the recorded version can be ahead of
    // the piece's real history after a downgrade/revert — the 1.3.9 swallow).
    if (from && v <= from && new RegExp(`^### ${v}\\s*$`, "m").test(out))
      continue;
    if (new RegExp(`^### ${v}\\s*$`, "m").test(out)) continue;
    out = appendReleaseToNotes(out, v);
  }
  // Downgrade (recorded > target): the loop appends nothing, leaving the
  // version line ahead of the binary forever — and needsUpdate true on
  // every boot (silent no-op churn). Rewrite the line to the deployed
  // version; release sections stay as history.
  if (recorded && versionCmp(recorded, target) > 0) {
    out = out.replace(
      VERSION_LINE_RE,
      `Current deployed skill version: ${target}`,
    );
  }
  return out;
}

/** Insert a new ### version section before the Current deployed skill version line. */
function appendReleaseToNotes(notes: string, version: string): string {
  const section = [`### ${version}`, "", deltaBullets(version), ""].join("\n");
  const line = `Current deployed skill version: ${version}`;
  if (VERSION_LINE_RE.test(notes)) {
    return notes.replace(VERSION_LINE_RE, `${section}${line}`);
  }
  return `${notes.trimEnd()}\n\n${section}${line}\n`;
}

export function deployedVersionNeedsUpdate(
  recorded: string | null,
  target: string = SKILL_VERSION,
): boolean {
  return recorded !== target;
}
