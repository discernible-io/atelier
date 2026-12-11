# atelier TODO

**Last reviewed:** 2026-12-11

Open standards / product gaps only. Completed work lives in git history; do not treat README as the backlog.

**Docs consumption:** reference-only `../docs/docs` at commit `7885717123e8f2aaab722fa316211de60afe3355` (also stated in README).

## Open

| # | Item | Standard | Notes |
| --- | --- | --- | --- |
| S10 | **Remote deploy secrets** | cicd | Actions SSH/GHCR secrets still needed for remote deploy |
| S12 | **Docs submodule pin** | documentation | Optional upgrade from reference-only to pinned submodule |

## Explicitly out of scope (for now)

- Full forge UI / PR chrome
- Soft prompt-only controls without hard gate
- Separate priority / P-level fields
- Data-driven workflow as sole authority (option B)
- In-app user admin UI
- Funnel / land-mint surfaces
- Deployment-time RODiT test-constitution suite (N/A until dual-tier API deploy)
- Trivy image scan gate (deferred)
- Passport JWKS crypto (federated peers use Rodit `/api/login` instead)
