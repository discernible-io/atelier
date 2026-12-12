#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
APP_DIR_DEFAULT="${REPO_ROOT}/../atelier-app"

APP_DIR="${APP_DIR:-$APP_DIR_DEFAULT}"
DRY_RUN=0
OVERWRITE=0

usage() {
  cat <<'EOF'
Usage: ./scripts/init-atelier-app.sh [--app-dir PATH] [--dry-run] [--overwrite]

Seeds the host runtime tree (default: <repo>/../atelier-app) expected by:
  - ./scripts/init.sh
  - ./scripts/deploy-local-podman.sh

Creates (without overwriting existing files unless --overwrite):
  - config/{development,main}.json + custom-environment-variables.json
  - deploy.env (DOMAIN=… + backup knobs for backup-canonical-git.sh)
  - secrets/secrets.env (from docs/secrets.env.example)
  - certs/fullchain.pem / privkey.pem (placeholders — replace before TLS deploy)
  - data/ backups/canonical/ logs/nginx/ nginx/ directories

Prefer ./scripts/init.sh for first-time practitioner setup (.env + npm + this tree).
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --app-dir)
      APP_DIR="${2:?missing value for --app-dir}"
      shift 2
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --overwrite)
      OVERWRITE=1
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

mkdir_p() {
  if [[ "$DRY_RUN" -eq 1 ]]; then
    echo "[dry-run] mkdir -p $*"
  else
    mkdir -p "$@"
  fi
}

write_file_if_missing_or_overwrite() {
  local path="$1"
  local mode="${2:-}"
  local content_file="${3:-}"
  local content_inline="${4:-}"

  if [[ -f "$path" && "$OVERWRITE" -ne 1 ]]; then
    echo "skip existing: $path"
    return 0
  fi

  if [[ "$DRY_RUN" -eq 1 ]]; then
    echo "[dry-run] write $path"
    return 0
  fi

  mkdir -p "$(dirname "$path")"

  if [[ -n "$content_file" ]]; then
    cp "$content_file" "$path"
  else
    printf '%s' "$content_inline" >"$path"
  fi

  if [[ -n "$mode" ]]; then
    chmod "$mode" "$path" || true
  fi
  echo "wrote: $path"
}

echo "==> APP_DIR: $APP_DIR"
echo "==> Mode: dry-run=$DRY_RUN overwrite=$OVERWRITE"

mkdir_p "${APP_DIR}/"{certs,config,data,backups/canonical,logs,nginx,secrets}

# --- config/ (deployment tier defaults; bind-mounted to /app/config in the API container) ---
for f in custom-environment-variables.json development.json main.json; do
  src="${REPO_ROOT}/config/examples/${f}"
  if [[ "$f" == "custom-environment-variables.json" ]]; then
    src="${REPO_ROOT}/config/custom-environment-variables.json"
  fi
  if [[ ! -f "$src" ]]; then
    echo "missing config template: $src" >&2
    exit 1
  fi
  write_file_if_missing_or_overwrite "${APP_DIR}/config/${f}" 0644 "$src" ""
done
chmod 755 "${APP_DIR}/config" 2>/dev/null || true

# --- secrets/secrets.env ---
SECRETS_TEMPLATE="${REPO_ROOT}/docs/secrets.env.example"
SECRETS_FILE="${APP_DIR}/secrets/secrets.env"

write_file_if_missing_or_overwrite "$SECRETS_FILE" 0600 "$SECRETS_TEMPLATE" ""

# --- certs placeholders (plain text — not PEM; replace with real LE files before TLS) ---
FULLCHAIN_FILE="${APP_DIR}/certs/fullchain.pem"
write_file_if_missing_or_overwrite "$FULLCHAIN_FILE" 0644 "" \
  "REPLACE_WITH_LETSENCRYPT_FULLCHAIN_PEM"$'\n'
PRIVKEY_FILE="${APP_DIR}/certs/privkey.pem"
write_file_if_missing_or_overwrite "$PRIVKEY_FILE" 0600 "" \
  "REPLACE_WITH_LETSENCRYPT_PRIVKEY_PEM"$'\n'

mkdir_p "${APP_DIR}/data"
mkdir_p "${APP_DIR}/logs/nginx"

# --- deploy.env (host-only; sourced by deploy-local-podman.sh + backup-canonical-git.sh) ---
write_file_if_missing_or_overwrite "${APP_DIR}/deploy.env" 0600 "" "$(cat <<'EOF'
# Host deploy knobs for ./scripts/deploy-local-podman.sh (sourced when present).
# Not loaded into the API container — secrets stay in secrets/secrets.env.
DOMAIN=domain-not-set.example.com

# Canonical git backups (./scripts/backup-canonical-git.sh). Relative paths resolve
# under this atelier-app tree. Uncomment to override defaults.
# BACKUP_SOURCE=data/canonical.git
# BACKUP_DIR=backups/canonical
# BACKUP_KEEP=7
EOF
)"

# If deploy.env already existed without backup knobs, append a commented block once.
ensure_backup_knobs_in_deploy_env() {
  local path="${APP_DIR}/deploy.env"
  [[ -f "$path" ]] || return 0
  if grep -q 'BACKUP_KEEP\|backup-canonical-git' "$path" 2>/dev/null; then
    return 0
  fi
  if [[ "$DRY_RUN" -eq 1 ]]; then
    echo "[dry-run] append backup knobs to $path"
    return 0
  fi
  cat >>"$path" <<'EOF'

# Canonical git backups (./scripts/backup-canonical-git.sh). Relative paths resolve
# under this atelier-app tree. Uncomment to override defaults.
# BACKUP_SOURCE=data/canonical.git
# BACKUP_DIR=backups/canonical
# BACKUP_KEEP=7
EOF
  echo "appended backup knobs: $path"
}

ensure_backup_knobs_in_deploy_env

cat <<EOF
==> Initialized (placeholders created where missing).

To use this for deploy:
1) Set DOMAIN in ${APP_DIR}/deploy.env (and match nginx server_name / LE certs)
2) Replace the placeholder certs in:
   ${APP_DIR}/certs/{fullchain.pem,privkey.pem}
3) Replace / extend secrets in:
   ${APP_DIR}/secrets/secrets.env
   (set SECURITY_OPTIONS_SESSION_SECRET when Rodit login is enabled)
4) Then run:
   ./scripts/deploy-local-podman.sh

Canonical git incident backups (host-local under ${APP_DIR}/backups/canonical):
  ./scripts/backup-canonical-git.sh
EOF

