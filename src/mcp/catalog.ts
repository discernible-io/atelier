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
    http: "GET /v1/docs",
    description:
      "List documents (filter/sort: kind, owner, status, close_reason, team, user, rodit_id, approved_by, due_date, due_before, due_after, event, sort, order)",
  },
  {
    name: "read",
    http: "GET /v1/docs/{id}",
    description: "Read a document by id",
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
      "Named work view (active|backlog|planned-backlog|unplanned-backlog|overdue|by-owner|by-team); prefer list for custom filter/sort",
  },
  {
    name: "workflow_drift",
    http: "GET /v1/workflow/drift",
    description: "Compare meta/workflow.md to code authority",
  },
  {
    name: "create_team",
    http: "POST /v1/teams",
    description: "Create a team document (seeds Links member: caller)",
  },
  {
    name: "join_team",
    http: "POST /v1/teams/{id}/join",
    description: "Add yourself to a team's Links member list",
  },
  {
    name: "create_work",
    http: "POST /v1/work",
    description: "Create a work document",
  },
  {
    name: "claim",
    http: "POST /v1/work/{id}/claim",
    description: "Claim unowned or team-owned work (if you are a team member)",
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
    http: null,
    description:
      "MCP-only: bundle claim | patch | event (same gate as discrete tools)",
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
