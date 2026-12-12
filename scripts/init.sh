#!/usr/bin/env bash
# Practitioner bootstrap for atelier.
# Seeds local .env and the sibling runtime tree (config / secrets / certs / data).
#
# Usage (repo root):
#   ./scripts/init.sh
#   ./scripts/init.sh --app-dir /path/to/atelier-app
#   ./scripts/init.sh --skip-app          # .env + npm only
#   ./scripts/init.sh --skip-npm
#   ./scripts/init.sh --overwrite         # re-copy templates into atelier-app
#   ./scripts/init.sh --dry-run
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
APP_DIR_DEFAULT="${REPO_ROOT}/../atelier-app"
APP_DIR="${APP_DIR:-$APP_DIR_DEFAULT}"
SKIP_APP=0
SKIP_NPM=0
OVERWRITE=0
DRY_RUN=0

usage() {
  cat <<'EOF'
Usage: ./scripts/init.sh [options]

Practitioner bootstrap:
  1) npm install (unless --skip-npm)
  2) copy .env.example → .env when missing
  3) seed sibling ../atelier-app via init-atelier-app.sh (unless --skip-app)

Options:
  --app-dir PATH   Runtime tree (default: <repo>/../atelier-app)
  --skip-app       Skip atelier-app seeding (local .env / npm only)
  --skip-npm       Skip npm install
  --overwrite      Re-copy atelier-app templates over existing files
  --dry-run        Print actions without writing
  -h, --help       Show this help

atelier-app holds host-specific config, secrets, certs, and data.
Do not initialize git there for a normal install — never commit secrets or data.
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --app-dir)
      APP_DIR="${2:?missing value for --app-dir}"
      shift 2
      ;;
    --skip-app)
      SKIP_APP=1
      shift
      ;;
    --skip-npm)
      SKIP_NPM=1
      shift
      ;;
    --overwrite)
      OVERWRITE=1
      shift
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    -*)
      echo "unknown flag: $1" >&2
      usage >&2
      exit 2
      ;;
    *)
      echo "unexpected arg: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

cd "$REPO_ROOT"

run() {
  if [[ "$DRY_RUN" -eq 1 ]]; then
    echo "[dry-run] $*"
  else
    "$@"
  fi
}

echo "==> Repo: $REPO_ROOT"

# --- npm ---
if [[ "$SKIP_NPM" -eq 1 ]]; then
  echo "==> npm: skipped"
elif [[ -f package-lock.json ]]; then
  echo "==> npm ci"
  run npm ci
else
  echo "==> npm install"
  run npm install
fi

# --- local .env ---
ENV_FILE="${REPO_ROOT}/.env"
ENV_EXAMPLE="${REPO_ROOT}/.env.example"
if [[ -f "$ENV_FILE" && "$OVERWRITE" -ne 1 ]]; then
  echo "skip existing: $ENV_FILE"
elif [[ ! -f "$ENV_EXAMPLE" ]]; then
  echo "missing $ENV_EXAMPLE" >&2
  exit 1
elif [[ "$DRY_RUN" -eq 1 ]]; then
  echo "[dry-run] write $ENV_FILE"
else
  cp "$ENV_EXAMPLE" "$ENV_FILE"
  chmod 600 "$ENV_FILE" || true
  echo "wrote: $ENV_FILE"
fi

# --- sibling atelier-app ---
if [[ "$SKIP_APP" -eq 1 ]]; then
  echo "==> atelier-app: skipped"
else
  init_args=(--app-dir "$APP_DIR")
  [[ "$OVERWRITE" -eq 1 ]] && init_args+=(--overwrite)
  [[ "$DRY_RUN" -eq 1 ]] && init_args+=(--dry-run)
  echo "==> atelier-app: ./scripts/init-atelier-app.sh ${init_args[*]}"
  "$REPO_ROOT/scripts/init-atelier-app.sh" "${init_args[@]}"
fi

# Stale gate marker from a crashed push must not survive init/redeploy (CC-0003).
DATA_DIR="${ATELIER_DATA_DIR:-${APP_DIR}/data}"
GATE_ALLOW="${ATELIER_GIT_BARE:-${DATA_DIR}/canonical.git}/atelier-gate.allow"
if [[ -f "$GATE_ALLOW" ]]; then
  if [[ "$DRY_RUN" -eq 1 ]]; then
    echo "[dry-run] rm stale gate marker: $GATE_ALLOW"
  else
    rm -f "$GATE_ALLOW"
    echo "removed stale gate marker: $GATE_ALLOW"
  fi
fi

cat <<EOF

==> Init complete.

Local API (repo .env + optional sibling config):
  npm run start:dev
  # optional shared data with deploy:
  #   export ATELIER_DATA_DIR=${APP_DIR}/data

Podman deploy (after real secrets + TLS PEMs):
  edit ${APP_DIR}/secrets/secrets.env
  replace ${APP_DIR}/certs/{fullchain.pem,privkey.pem}
  ./scripts/deploy-local-podman.sh

Notes:
  - Default APP_DIR is the sibling path (${APP_DIR_DEFAULT}).
  - Override with --app-dir or APP_DIR=… for both init and deploy-local-podman.sh.
  - Do not git-init atelier-app for a normal install (secrets/certs/data stay host-local).
EOF
