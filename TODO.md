# atelier TODO

**Last reviewed:** 2026-12-06  
**Status of tree:** v0.2 product + docs standards; CodeBigornia S14–S16 closed; S10 repo path landed (host secrets + Trivy deferred).

This backlog tracks product work and standards gaps for the gated git markdown workshop. Update a row when behavior lands; do not treat README alone as the open-work list.

**Docs consumption:** reference-only `../docs/docs` at commit `6af9aebc88dc1052e476d18429e7cc586892b327`.

## Done in v0.1 / v0.2 (product)

See git history through the MCP/forge/hardening release. Highlights: local+forge git gate, MCP, Passport, proposal refs, pre-receive, workflow drift, links, history, CAS, break-glass, hashed keys, team/actor integrity, GET warnings, tests, OpenAPI, container docs.

## Done — docs standards (S1–S11, S14–S16)

| # | Item | Notes |
| --- | --- | --- |
| S1 | Tier vocabulary | `NODE_ENV` is `development` \| `main` only; rejects `production`/`prod` |
| S2 | Configuration module | `config/{development,main}.json` + env map; `loadConfig` sole reader; validate + startup snapshot |
| S3 | Logging + errors | Structured logger; `{ error: { code, message }, requestId, timestamp }` |
| S4 | Idempotency + shutdown | `data/idempotency/`; SIGTERM/SIGINT drain |
| S5 | One pre-receive policy | `src/git/pre-receive-policy.ts` + CLI; hook execs CLI |
| S6 | OpenAPI access tiers | `x-access-level`, nested Error, 401/403 |
| S7 | TS + Biome | `verbatimModuleSyntax` / `isolatedModules` / `forceConsistentCasingInFileNames`; `npm run check` |
| S8 | CI workflow gates | SHA-pinned actions, gitleaks before install, audit, TZ/LANG, permissions, `.gitleaks.toml` |
| S9 | Image shape | Digest-pinned alpine multi-stage; npm stripped; `node dist/index.js`; `NODE_ENV=main` |
| S11 | Docs pin in README | TODO + docs commit cited |
| S14 | Minimum package age | `scripts/enforce-minimum-package-age.mjs` before `npm ci` in `ci.yml` / `deploy.yml` |
| S15 | Remove unused yaml | Dropped direct `yaml` dependency |
| S16 | Remove dead symbols | Removed `authenticatePassportStub`, `probeForgeRemote`, unused `rid` |

## Open

| # | Item | Standard | Notes |
| --- | --- | --- | --- |
| S10 | **Deploy topology (host)** | cicd | Repo: `deploy.yml`, GHCR SHA + SBOM/provenance, linger script done. Still need host `secrets/secrets.env` + Actions SSH/GHCR secrets on first hosting. **Trivy deferred** |
| S12 | **Docs submodule pin** | documentation | Optional upgrade from reference-only to pinned submodule |
| S13 | **Passport JWKS crypto** | coding | Full async JWKS verify without trusted-ingress / development shortcuts |

## Explicitly out of scope (for now)

- Full forge UI / PR chrome
- Soft prompt-only controls without hard gate
- Separate priority / P-level fields
- Data-driven workflow as sole authority (option B)
- In-app user admin UI
- Funnel / land-mint surfaces
- Deployment-time RODiT test-constitution suite (N/A until dual-tier API deploy)
- Trivy image scan gate (deferred)
