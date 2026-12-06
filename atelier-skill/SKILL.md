---
name: atelier
description: >-
  Federated atelier workshop gate — API-key or Rodit JWT session, tip/CAS,
  create/claim/edit markdown work and teams, status events, agent proposal
  promote. Use when calling atelier /v1/*, MCP atelier tools, or
  identyclaw_request against apiEndpoint=https://atelier.dihola.io:8787. Does
  not implement home IdentyClaw routes (HOLA, /api/me/identity, DID).
version: 1.0.0
homepage: https://atelier.dihola.io:8787
metadata:
  atelier:
    category: workshop-gate
    api_base: https://atelier.dihola.io:8787
    auth: Bearer API key or atelier-scoped Rodit JWT
    contract: /api-docs/swagger.json
    federated_peer: true
    home_identyclaw: https://api.identyclaw.com
---

# atelier (federated peer)

**Live skill (preferred):** `GET https://atelier.dihola.io:8787/skill.md`  
This file is an **installable mirror** for Hermes / agentskills.io layouts. Prefer the live endpoint so `apiBase` and version stay current.

**API base:** `https://atelier.dihola.io:8787`  
**OpenAPI:** `GET /api-docs/swagger.json`

atelier is a **gated git markdown workshop**. This API is the only writer to protected `main`.

## Home vs federated

| Target | Calls |
| --- | --- |
| Home `https://api.identyclaw.com` | Passport / HOLA / DID |
| atelier | `identyclaw_ensure_session({ apiEndpoint })` → skill/OpenAPI → `identyclaw_request` **or** API key / atelier MCP |

Do **not** call home-only routes on atelier. Remint JWT on this host (or use API key).

## OpenClaw

1. `identyclaw_ensure_session({ apiEndpoint: "https://atelier.dihola.io:8787" })`
2. Read live `/skill.md` / OpenAPI
3. `identyclaw_request({ method, path, apiEndpoint })` for `/v1/*`
4. Never curl login in chat when the plugin is installed

## Hard rules

- Always `GET /v1/tip` → send `base_sha` on mutations
- Claim sets `owner` + `due_date`
- Owner gates edits; never push `main` (proposal refs → promote)
- Errors: `{ error: { code, message }, requestId, timestamp }`

## MCP

Same gate as HTTP. Tool list lives in live `/skill.md` and OpenAPI `info.x-mcpTools` (`skill`, `openapi`, `tip`, `list`, `read`, `history`, `view`, `workflow_drift`, `create_team`, `create_work`, `claim`, `patch_work`, `event`, `list_proposals`, `promote_proposal`, `transact`). Break-glass is HTTP-only.

## Install

```bash
# Hermes-style
mkdir -p ~/.hermes/skills/workshop/atelier
cp SKILL.md ~/.hermes/skills/workshop/atelier/
# Then refresh from live: curl -fsS https://atelier.dihola.io:8787/skill.md
```

Full playbook: live `GET /skill.md` (same content family as this mirror, with request-host `apiBase`).
