# atelier TODO

**Last reviewed:** 2026-12-06

Open standards / product gaps only. Completed work lives in git history; do not treat README as the backlog.

**Docs consumption:** reference-only `../docs/docs` at commit `6af9aebc88dc1052e476d18429e7cc586892b327`.

## Open

| # | Item | Standard | Notes |
| --- | --- | --- | --- |
| S10 | **Deploy topology (host)** | cicd | Repo path done (`deploy.yml`, GHCR SHA + SBOM/provenance, linger, `deploy-local-podman.sh`). Still need host `~/atelier-app/secrets/secrets.env` + Actions SSH/GHCR secrets on first hosting. **Trivy deferred** |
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
