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

Creates ~/atelier-app (or the provided --app-dir) directory structure expected by:
  - ./scripts/deploy-local-podman.sh

It creates placeholder files:
  - secrets/secrets.env (from docs/secrets.env.example)
  - certs/fullchain.pem (placeholder PEM)
  - certs/privkey.pem (placeholder PEM)

By default it will NOT overwrite existing files.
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
  local dir="$1"
  if [[ "$DRY_RUN" -eq 1 ]]; then
    echo "[dry-run] mkdir -p $dir"
  else
    mkdir -p "$dir"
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

mkdir_p "${APP_DIR}/"{certs,data,logs,nginx,secrets}

# --- secrets/secrets.env ---
SECRETS_TEMPLATE="${REPO_ROOT}/docs/secrets.env.example"
SECRETS_FILE="${APP_DIR}/secrets/secrets.env"

write_file_if_missing_or_overwrite "$SECRETS_FILE" 0600 "$SECRETS_TEMPLATE" ""

# --- certs/fullchain.pem (placeholder) ---
FULLCHAIN_FILE="${APP_DIR}/certs/fullchain.pem"
write_file_if_missing_or_overwrite "$FULLCHAIN_FILE" 0644 "" "$(cat <<'EOF'
-----BEGIN CERTIFICATE-----
PLACEHOLDER_FULLCHAIN_CERT — replace with real Let's Encrypt fullchain.pem
-----END CERTIFICATE-----
EOF
)"

# --- certs/privkey.pem (placeholder) ---
PRIVKEY_FILE="${APP_DIR}/certs/privkey.pem"
write_file_if_missing_or_overwrite "$PRIVKEY_FILE" 0600 "" "$(cat <<'EOF'
-----BEGIN PRIVATE KEY-----
PLACEHOLDER_PRIVATE_KEY — replace with real Let's Encrypt privkey.pem
-----END PRIVATE KEY-----
EOF
)"

mkdir_p "${APP_DIR}/data"
mkdir_p "${APP_DIR}/logs/nginx"

cat <<EOF
==> Initialized (placeholders created where missing).

To use this for deploy:
1) Replace the placeholder certs in:
   ${APP_DIR}/certs/{fullchain.pem,privkey.pem}
2) Replace / extend secrets in:
   ${APP_DIR}/secrets/secrets.env
3) Then run:
   ./scripts/deploy-local-podman.sh
EOF

