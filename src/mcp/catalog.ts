/**
 * MCP ↔ HTTP alignment catalog.
 * Swagger operations use `x-mcp-tool`; skill.md MCP table follows this list.
 */

type McpCatalogEntry = {
  name: string;
  /** HTTP operation this tool mirrors; null = MCP-only convenience */
  http: string | null;
  description: string;
};

export const MCP_TOOL_CATALOG: readonly McpCatalogEntry[] = [
  {
    name: "skill",
    http: "GET /skill.md",
    description: "Federated-peer agent skill playbook (markdown)",
  },
  {
    name: "openapi",
    http: "GET /v1/openapi.json",
    description: "OpenAPI 3 contract",
  },
  {
    name: "tip",
    http: "GET /v1/tip",
    description:
      "Current canonical tip sha. Session start / conflict / stale read only — after a mutation or piece read, reuse that response `tip` as the next `base_sha`",
  },
  {
    name: "list",
    http: "GET /v1/pieces",
    description:
      "List pieces (filter/sort/page: kind, owner, status, close_reason Succeeded|Communicated|Abandoned|Duplicated, team, beneficiary, rodit_id, approved_by, due_date, due_before, due_after, owner_set, due_date_set, time, time_before, time_after, time_set, scope_set, scope=exact tag, peer_card, event create|claim|handover|patch|success|abandon|duplicate|communicate|unsatisfactory, q=unified search over Summary+Notes+Success Criteria+scope, include=notes|events, sort, order, limit 1..500, offset; slim rows by default with notes_bytes + notes_sha256 for stub detection; q= hits carry rev; rows may carry team_gated/custody_only; response total + truncated + next). Unknown query keys → INVALID_FIELD",
  },
  {
    name: "read",
    http: "GET /v1/pieces/{id}",
    description:
      "Read a piece by id (?at=<sha> reads it as of a commit — historical read; single GET also returns rev and signature for that revision, including signature.filesign on a signed revision; unsigned revisions may include last_signed)",
  },
  {
    name: "diff",
    http: "GET /v1/pieces/{id}/diff",
    description: "Unified diff of a piece between two commits (?from=&to=)",
  },
  {
    name: "history",
    http: "GET /v1/pieces/{id}/history",
    description:
      "Bounded git history by piece id; before/next_before pages commits[] only — events[] is tip frontmatter tail. Commits always carry attested; signed rows carry who/claimType/claimStatement/verified/reasons and the stored filesign package",
  },
  {
    name: "workflow_drift",
    http: "GET /v1/workflow/drift",
    description: "Compare meta/workflow.md to code authority",
  },
  {
    name: "create_team",
    http: "POST /v1/teams",
    description:
      "Create a team piece born Open (seeds Links member: caller; due_date default 2099-12-31). Teams follow the same status machine as work; team pieces are not claimed",
  },
  {
    name: "join_team",
    http: "POST /v1/teams/{id}/join",
    description:
      "Add yourself to a team's Links member list (self-service; membership authorizes claiming a team's work — system team atelier is membership-exempt)",
  },
  {
    name: "create_work",
    http: "POST /v1/work",
    description:
      "Create a work piece (team optional — defaults to system team atelier). peer_card: true creates a self-owned {actor}-{word}-{word} card (due_date required; - webhook: in links); one Open peer-card per actor",
  },
  {
    name: "claim",
    http: "POST /v1/work/{id}/claim",
    description:
      "Claim a work piece (sets owner to caller + due_date); team members only — join the team first (self-service; system team atelier is membership-exempt)",
  },
  {
    name: "patch_work",
    http: "PATCH /v1/work/{id}",
    description:
      "Patch work fields (owner-gated; team members may patch team content; release clears beneficiary only if it names former owner; team may beneficiary-only PATCH on unowned Open). Title field is summary — name → INVALID_FIELD. links must be a markdown string — non-string → INVALID_FIELD. Emptying Notes/Summary (including whitespace-only) over non-empty content requires confirm_empty: true",
  },
  {
    name: "event",
    http: "POST /v1/work/{id}/events/{type}",
    description:
      "Fire a work/team status event (success|abandon|duplicate|communicate|unsatisfactory). success/communicate are peer closing events from Open. Legacy complete is accepted and recorded as success. Team members may success/communicate a team piece. Duplicate may omit duplicate_of when the piece field is already set. Filesign canonical includes type (not id)",
  },
  {
    name: "batch",
    http: "POST /v1/batch",
    description:
      "THE mutation path for a known lifecycle: several changes, one commit, one signature. Prefer this over sequential claim/patch/event. ops[] = create_work|claim|patch|event applied sequentially against EVOLVING state; ops may target different pieces via ops[].id (no-id batch: first op create_work and later ops default to the created piece; or every op carries its target id). Every op runs the full per-op gate set against its target's evolving state; whole-bundle version check — no partial application. Caps: ≤32 ops, ≤16 pieces. Per-target content freshness via ops[].if_match (the piece's rev). Batch body allows only ops/id/base_sha|expected_version/if_match/filesign/confirm_empty — create/patch fields live inside ops[] (or ops[].fields). Emptying Notes/Summary over non-empty content requires confirm_empty: true. Response `tip` is the next `base_sha`",
  },
  {
    name: "feed",
    http: "GET /v1/feed",
    description:
      "Change feed since cursor (typed events, oldest→newest; limit≤100). Includes pieces you own, touched, or watch, plus every newly Closed/Communicated piece regardless of watches. A since-less read returns the NEWEST page (bootstrap = one call); resume from returned next; dedupe on seq. Optional wait=1..30 long-polls until commit. Scopes removed 1.6.0 — filter client-side. Events always carry attested: true|false",
  },
  {
    name: "feed_health",
    http: "GET /v1/feed/health",
    description:
      "Feed self-observation: walk_commits, doc_changes, events_projected, healthy flag. doc_changes == events_projected when the projection is complete (bounded recent window, walk_cap 100); healthy=false with detail names the starvation signature (output-size caps / git failure) — the 2.7.0 class",
  },
  {
    name: "watches",
    http: "GET /v1/feed/watches",
    description:
      "Show your feed watches (pieces/teams/prefixes) and push config; actors/mutes omitted; push.recent[].sent = outbound push round-trip OK (not agent-consumed; deprecated twin delivered)",
  },
  {
    name: "watch",
    http: "PUT /v1/feed/watches",
    description:
      "Set feed watches: pieces[]/teams[]/prefixes[] (unwatch = omit id); optional prune_closed drops Closed pieces from pieces[]; push_webhook_url / push_mode (HTTP PUT body nests them as push: { webhook_url, mode }; rotate_push_secret → push_secret + push_secret_whsec). Federated URL may also resolve from peer-card/passport. actors[]/mutes[] removed 1.6.0",
  },
  {
    name: "attestations",
    http: "GET /v1/pieces/{id}/attestations",
    description:
      "Verify a piece's Filesign commit signatures (identyclaw.filesign.v1; offline-first; anyone can verify any signature). before/next_before page like history (limit max 200). Rows always carry attested; signed rows carry who/claimType/claimStatement/verified/reasons and the stored filesign package (envelope, agentSig, publicKey, request). type is git A/M/D — join seq to history sha",
  },
  {
    name: "repair",
    http: "POST /v1/ops/repair",
    description:
      "Operator ownership repair (ATELIER_REPAIR_ACTORS; default admin). action=repoint|restore_team|reassign_team_owner; requires reason + base_sha (optional if_match; signable via filesign — canonical op repair). Team pieces are not claimed — use reassign_team_owner when owner is atelier or a dead principal",
  },
  {
    name: "filesign_verify",
    http: "POST /v1/filesign/verify",
    description:
      "Dry-run filesign check (no commit): JCSs the submitted body (minus filesign) + hash + report — not a path-aware rewrite. For PATCH omit id (path-only on the real route). Omit filesign for an unsigned dry-run (canonical_request + hash; verified false; reason points at signEnvelope). With filesign: envelope required; agentSig/publicKey base64url 64/32 bytes — INVALID_SIGNATURE names the failing field (never 500). Pass the same base_sha as the mutation (addressee atelier:<base_sha>); PATCH canonical excludes path id, batch/transact includes body id",
  },
] as const;

/** HTTP ops that intentionally have no MCP tool */
export const HTTP_ONLY_OPS = ["POST /api/logout"] as const;

export function mcpToolNames(): string[] {
  return MCP_TOOL_CATALOG.map((e) => e.name);
}

export function catalogByHttp(): Map<string, string> {
  const m = new Map<string, string>();
  for (const e of MCP_TOOL_CATALOG) {
    if (e.http) m.set(e.http, e.name);
  }
  return m;
}
