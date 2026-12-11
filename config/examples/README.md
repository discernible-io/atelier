# Deployment tier config (templates)

These JSON files are **not** loaded from the gate repo at runtime.

Copy into `../atelier-app/config/` via `./scripts/init-atelier-app.sh`. Deploy bind-mounts that directory to `/app/config` in the API container (`ATELIER_CONFIG_DIR=/app/config`).

The gate image only embeds `config/custom-environment-variables.json` (env → setting map). Rodit SDK (`@rodit/rodit-auth-be`) reads the same `NODE_CONFIG_DIR` tree.