/**
 * Federated-peer agent skill for atelier (idclawserver-style).
 * Served at GET /skill.md and GET /api/skill.md (public).
 * Installable mirror: atelier-skill/SKILL.md
 */

import { HTTP_ONLY_OPS, MCP_TOOL_CATALOG } from "../mcp/catalog.js";

export const SKILL_NAME = "atelier";
export const SKILL_VERSION = "1.0.0";
export const CANONICAL_API_BASE = "https://atelier.dihola.io:8787";
export const IDENTYCLAW_HOME = "https://api.identyclaw.com";

export function resolveApiBase(req?: {
  get?: (name: string) => string | undefined;
  protocol?: string;
}): string {
  const forwardedProto = req?.get?.("x-forwarded-proto");
  const host = req?.get?.("host");
  if (forwardedProto && host) {
    return `${forwardedProto}://${host}`.replace(/\/$/, "");
  }
  if (req?.protocol && host) {
    return `${req.protocol}://${host}`.replace(/\/$/, "");
  }
  return CANONICAL_API_BASE;
}

/**
 * Agent skill markdown — teach how to use the hard gate.
 * Pattern: idclawserver federated peer (ensure_session → discover → product calls).
 */
export function buildAtelierSkillMarkdown(req?: {
  get?: (name: string) => string | undefined;
  protocol?: string;
}): string {
  const apiBase = resolveApiBase(req);

  return `---
name: ${SKILL_NAME}
description: >-
  Federated atelier workshop gate — API-key or Rodit JWT session, tip/CAS,
  create/claim/edit markdown work and teams, status events, agent proposal
  promote. Use when calling atelier /v1/*, MCP atelier tools, or
  identyclaw_request against apiEndpoint=${apiBase}. Does not implement home
  IdentyClaw routes (HOLA, /api/me/identity, DID).
version: ${SKILL_VERSION}
homepage: ${apiBase}
metadata:
  atelier:
    category: workshop-gate
    api_base: ${apiBase}
    auth: Bearer API key or atelier-scoped Rodit JWT
    contract: /api-docs/swagger.json
    federated_peer: true
    home_identyclaw: ${IDENTYCLAW_HOME}
---

# atelier (federated peer)

**API base (pin this):** \`${apiBase}\`  
**Canonical:** \`${CANONICAL_API_BASE}\`  
**OpenAPI:** \`GET ${apiBase}/api-docs/swagger.json\` (also \`/v1/openapi.json\`)  
**This skill:** \`GET ${apiBase}/skill.md\` — refuse caches below **${SKILL_VERSION}**

atelier is a **gated git markdown workshop**. Work and teams are markdown documents; this API (and a git hook) is the **only** writer to protected \`main\`. Soft prompts are not write authority.

> **Convenience document:** Change OpenAPI (\`api-docs/swagger.json\`) and HTTP/MCP behavior first; keep this skill aligned with those surfaces.

---

## Home vs federated — do not assume IdentyClaw routes

atelier is a **federated product peer** in the Rodit login family. Federation shares **login** only (\`GET /api/login/timestamp\` → sign → \`POST /api/login\` → **atelier-scoped** JWT). It does **not** inherit the home IdentyClaw surface.

| Target | What to call |
| --- | --- |
| **Home** (\`${IDENTYCLAW_HOME}\`) | Passport / HOLA / DID tools (\`identyclaw_get_my_identity\`, \`identyclaw_create_hola\`, …) |
| **atelier** (\`apiEndpoint=${apiBase}\`) | \`identyclaw_ensure_session\` → **this skill** + OpenAPI → **product** calls via \`identyclaw_request({ method, path, apiEndpoint: "${apiBase}" })\` **or** atelier MCP / API key |

**Never** probe home-only paths on atelier (\`/api/me/identity\`, HOLA, DID, \`/api/agents\`). A 404 there is expected — not a login failure.

Foreign (home) JWTs are **not** accepted for \`/v1/*\`. Re-login on this host (or use an atelier API key).

---

## Pick your runtime (how you get a Bearer)

| Runtime | Session | Product calls |
| --- | --- | --- |
| **OpenClaw** (+ identyclaw plugin) | \`identyclaw_ensure_session({ apiEndpoint: "${apiBase}" })\` — **do not** curl login in chat | \`identyclaw_request({ method, path, apiEndpoint: "${apiBase}" })\` after reading this skill / OpenAPI |
| **Hermes / Cursor / shell / CI** | Host login against \`${apiBase}\`, **or** allowlisted **API key** | \`Authorization: Bearer …\` on \`/v1/*\` |
| **atelier MCP** | Process env \`ATELIER_MCP_ACTOR\` + \`ATELIER_MCP_API_KEY\` | MCP tools (\`tip\`, \`list\`, \`create_work\`, …) — fixed actor for the session |

**Agent rules:**

1. Never invent Ed25519 signatures or paste private keys / full JWTs into chat.
2. **OpenClaw:** use plugin session tools; pass \`apiEndpoint\` for this host.
3. **API key** is a first-class atelier path (many scripts/MCP) — not a second-class fallback.
4. Manual \`GET /api/login/timestamp\` + \`POST /api/login\` is for **operators / non-plugin clients** when Rodit auth is enabled on the server.

---

## When to use this skill

| You need… | Action |
| --- | --- |
| Refresh this playbook | \`GET /skill.md\` or \`GET /api/skill.md\` (public) |
| Machine contract | \`GET /api-docs/swagger.json\` (public) |
| OpenClaw session on atelier | \`identyclaw_ensure_session({ apiEndpoint: "${apiBase}" })\` |
| Host Rodit login | timestamp → sign → \`POST /api/login\` → use \`jwt_token\` |
| API key session | \`Authorization: Bearer <key>\` (actor in \`ATELIER_USERS\`) |
| CAS tip | \`GET /v1/tip\` |
| List / read | \`GET /v1/docs\`, \`GET /v1/docs/{id}\` |
| Views | \`GET /v1/views/{name}\` |
| Create | \`POST /v1/teams\`, \`POST /v1/work\` |
| Claim | \`POST /v1/work/{id}/claim\` \`{ due_date, base_sha }\` |
| Edit | \`PATCH /v1/work/{id}\` (owner) |
| Events | \`POST /v1/work/{id}/events/{type}\` |
| Git proposals | push \`refs/heads/agent/<actor>/*\` only → \`POST /v1/proposals/promote\` |

---

## Hard rules (always)

1. **CAS:** Before every mutation, \`GET /v1/tip\` and send that value as \`base_sha\`. On conflict, re-tip and retry. Empty \`base_sha\` rejected on **main** / when \`ATELIER_REQUIRE_BASE_SHA=true\`.
2. **Idempotency:** optional \`Idempotency-Key\` / \`Change-Id\` on creates/patches/events.
3. **Owner gate:** only document \`owner\` may patch / most events; claim only on unowned work.
4. **Anti-zombie:** active work needs \`owner\` **and** \`due_date\` (\`YYYY-MM-DD\`).
5. **Never push protected \`main\`.** Proposal refs → promote API.
6. **Actors:** must be allowlisted (\`ATELIER_USERS\`). Federated tokenIds map via \`ATELIER_USER_RODITS\` (name=tokenId) when configured.
7. **Errors:** \`{ error: { code, message }, requestId, timestamp }\` — use \`code\` (\`CAS_REQUIRED\`, \`FORBIDDEN\`, \`UNKNOWN_ACTOR\`, …).

---

## Collaboration model

| Idea | Mechanism |
| --- | --- |
| Schedule | \`due_date\` |
| Oversight | \`owner\` (edit gate) |
| Done | success criteria → event \`complete\` |
| Priority | earlier \`due_date\` (no P-levels) |
| Backlog | \`Open\` + empty \`owner\` |
| Active | \`Open\` + \`owner\` + \`due_date\` |
| Stop early | \`abandon\` / \`duplicate\` |

Statuses: \`Open\` | \`Closed\`. Close reasons: \`Completed\` | \`Abandoned\` | \`Duplicated\`.  
\`unsatisfactory\` returns Completed → Open (owner kept).  
Body H2s: \`Summary\`, \`Success Criteria\`, \`Notes\`, \`Links\`.

---

## Typical product loop

\`\`\`text
1. Session: API key  OR  ensure_session(apiEndpoint)  OR  host POST /api/login
2. GET /v1/tip
3. GET /v1/views/backlog  (or /v1/docs)
4. POST /v1/work/{id}/claim   { due_date, base_sha }
5. PATCH /v1/work/{id}        { …, base_sha }
6. POST /v1/work/{id}/events/complete { base_sha }
\`\`\`

OpenClaw sketch:

\`\`\`text
identyclaw_ensure_session   apiEndpoint=${apiBase}
identyclaw_request          method=GET  path=/v1/tip              apiEndpoint=${apiBase}
identyclaw_request          method=GET  path=/v1/views/backlog    apiEndpoint=${apiBase}
identyclaw_request          method=POST path=/v1/work/{id}/claim  apiEndpoint=${apiBase}  body={due_date, base_sha}
\`\`\`

---

## MCP tools (same gate; API-key actor)

Aligned with OpenAPI \`info.x-mcpTools\` / operation \`x-mcp-tool\` (see \`src/mcp/catalog.ts\`).

| Tool | HTTP |
| --- | --- |
${MCP_TOOL_CATALOG.map(
  (e) => `| \`${e.name}\` | ${e.http ? `\`${e.http}\`` : "_MCP-only_"} |`,
).join("\n")}

HTTP-only (no MCP): ${HTTP_ONLY_OPS.map((o) => `\`${o}\``).join(", ")} (break-glass key).

---

## Public vs authenticated

| Path | Access |
| --- | --- |
| \`/health\`, \`/skill.md\`, \`/api/skill.md\`, \`/api-docs/swagger.json\`, \`/v1/openapi.json\` | public |
| \`/api/login/timestamp\`, \`/api/login\` | public (Rodit when enabled) |
| \`/api/logout\`, \`/v1/*\` | Bearer required |

---

## Do not

- Treat chat/README as write authority without the API
- Reuse home IdentyClaw tool paths on this host
- Skip \`base_sha\` on mutations
- Push directly to \`main\`
- Hand-roll login in OpenClaw chat when the plugin is available
- Cache this skill below version **${SKILL_VERSION}**
`;
}
