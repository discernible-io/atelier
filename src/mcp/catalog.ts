/**
 * MCP ↔ HTTP alignment catalog.
 * Swagger operations use `x-mcp-tool`; skill.md MCP table follows this list.
 * Break-glass stays HTTP-only (privileged key, not MCP actor).
 */

export type McpCatalogEntry = {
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
    http: "GET /api-docs/swagger.json",
    description: "OpenAPI 3 contract (same as /v1/openapi.json)",
  },
  {
    name: "tip",
    http: "GET /v1/tip",
    description: "Current canonical tip sha",
  },
  {
    name: "list",
    http: "GET /v1/pieces",
    description:
      "List pieces (filter/sort: kind, owner, status, close_reason, team, user, rodit_id, approved_by, due_date, due_before, due_after, event, sort, order)",
  },
  {
    name: "read",
    http: "GET /v1/pieces/{id}",
    description:
      "Read a piece by id (?at=<sha> reads it as of a commit — historical read; single GET also returns rev)",
  },
  {
    name: "diff",
    http: "GET /v1/pieces/{id}/diff",
    description: "Unified diff of a piece between two commits (?from=&to=)",
  },
  {
    name: "history",
    http: "GET /v1/history",
    description: "Bounded git + event history (id or path)",
  },
  {
    name: "view",
    http: "GET /v1/views/{name}",
    description:
      "Named work view (active|backlog|planned-backlog|unplanned-backlog|overdue|overdue-planned|stale-claims|by-owner|by-team); prefer list for custom filter/sort",
  },
  {
    name: "workflow_drift",
    http: "GET /v1/workflow/drift",
    description: "Compare meta/workflow.md to code authority",
  },
  {
    name: "create_team",
    http: "POST /v1/teams",
    description: "Create a team piece (seeds Links member: caller)",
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
      "Create a work piece (team optional — defaults to the membership-exempt system team atelier; zero-ceremony)",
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
      "Patch work fields (owner-gated; owner may be actor or team id)",
  },
  {
    name: "event",
    http: "POST /v1/work/{id}/events/{type}",
    description:
      "Fire a work status event (complete|abandon|duplicate|communicate|unsatisfactory)",
  },
  {
    name: "list_proposals",
    http: "GET /v1/proposals",
    description:
      "List own agent proposal refs (defaults to caller; other actors require break-glass)",
  },
  {
    name: "promote_proposal",
    http: "POST /v1/proposals/promote",
    description:
      "Gated merge of own refs/heads/agent/<actor>/* into main (cross-actor promote forbidden)",
  },
  {
    name: "transact",
    http: "POST /v1/work/{id}/transact",
    description:
      "DEPRECATED 1.5.0 (removed 1.6.0) — use batch. Bundle claim|patch|event ops under ONE version check and ONE commit (ops apply sequentially against evolving state; whole-bundle conflict — no partial application)",
  },
  {
    name: "batch",
    http: "POST /v1/batch",
    description:
      "THE mutation path: several changes, one commit, one signature. ops[] = create_work|claim|patch|event applied sequentially against evolving state; without id the first op must be create_work (later ops apply to the created piece); whole-bundle version check — no partial application",
  },
  {
    name: "feed",
    http: "GET /v1/feed",
    description:
      "Change feed since cursor (typed events, oldest→newest; scope=mine|watched|all — all requires since; limit≤100). Resume from returned next (on rewind: oldest_available); dedupe on seq",
  },
  {
    name: "watches",
    http: "GET /v1/feed/watches",
    description:
      "Show your feed watches (pieces/teams/prefixes/actors/mutes) and push config",
  },
  {
    name: "watch",
    http: "PUT /v1/feed/watches",
    description:
      "Set feed watches: pieces[] (piece ids), teams[] (current+future pieces), prefixes[] ([topic] summary convention), actors[] (commits by those actors), mutes[]; push.endpoint (+ rotate_push_secret for API-key Standard Webhooks, or federated Rodit delivery when no secret)",
  },
  {
    name: "attestations",
    http: "GET /v1/pieces/{id}/attestations",
    description:
      "Verify a piece's Filesign commit signatures (identyclaw.filesign.v1; offline-first; any user can verify any signature)",
  },
  {
    name: "filesign_verify",
    http: "POST /v1/filesign/verify",
    description:
      "Dry-run filesign check (no commit): echoes the gate's canonical request + hash + report so clients can diff their canonical form",
  },
] as const;

/** HTTP ops that intentionally have no MCP tool */
export const HTTP_ONLY_OPS = [
  "POST /v1/ops/breakglass",
  "POST /api/logout",
] as const;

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
