# Atelier as a coding standard

When a project adopts **atelier** as its collaboration pattern for people and agents:

## Gate all agent writes to the canonical git store

Agents must not push directly to protected `main`. All mutations go through the **atelier gate** (HTTP API or MCP tools). The gate:

- authenticates actors (`ATELIER_USERS` + API keys / Identyclaw Passport)
- enforces owner / due-date / status-event policy
- is the sole writer to protected history (`GIT_BACKEND=local|github|gitlab`)

Fetch-only clones are fine for reading. Proposal refs (`refs/heads/agent/<actor>/*`) may receive agent pushes; promotion into `main` is a gated merge API call. The bare-repo `pre-receive` hook shares that policy.

## Why

Prompt-only controls are not enough. Soft instructions drift; a hard gate keeps the markdown workshop coherent and auditable in git.

## Related

- Product README: repository root
- OpenAPI: source of truth [`api-docs/swagger.json`](../api-docs/swagger.json); served at `GET /v1/openapi.json` and `GET /api-docs/swagger.json`
- Agent skill: live `GET /skill.md` (federated-peer playbook); installable mirror [`atelier-skill/SKILL.md`](../atelier-skill/SKILL.md)
- MCP ↔ OpenAPI: [`src/mcp/catalog.ts`](../src/mcp/catalog.ts); swagger `info.x-mcpTools` + per-op `x-mcp-tool` (test: `test/mcp-swagger-align.test.ts`)
- Workflow authority: code in `src/policy/workflow.ts` with drift check against `meta/workflow.md`
