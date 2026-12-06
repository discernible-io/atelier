#!/usr/bin/env bash
# Generate ATELIER_BREAKGLASS_KEY (ops maintenance; not a user class).
#
# Usage:
#   ./scripts/gen-breakglass-key.sh
#   ./scripts/gen-breakglass-key.sh --secrets-file ~/atelier-app/secrets/secrets.env
set -euo pipefail

secrets_file=""
dry_run=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --secrets-file)
      secrets_file="${2:-}"
      shift 2
      ;;
    --dry-run)
      dry_run=1
      shift
      ;;
    -h|--help)
      cat <<'EOF' >&2
Usage: ./scripts/gen-breakglass-key.sh [--secrets-file PATH] [--dry-run]
EOF
      exit 2
      ;;
    *)
      echo "unknown arg: $1" >&2
      exit 2
      ;;
  esac
done

key="$(openssl rand -hex 32)"

if [[ -z "$secrets_file" ]]; then
  cat <<EOF
# Set in secrets.env / env (plaintext bearer for ops only):
ATELIER_BREAKGLASS_KEY=${key}
EOF
  exit 0
fi

tmpdir="$(mktemp -d)"
trap 'rm -rf "$tmpdir"' EXIT
work="${tmpdir}/secrets.env"
if [[ -f "$secrets_file" ]]; then
  cp "$secrets_file" "$work"
else
  : >"$work"
fi
grep -vE '^ATELIER_BREAKGLASS_KEY=' "$work" >"${work}.new" || true
printf 'ATELIER_BREAKGLASS_KEY=%s\n' "$key" >>"${work}.new"
mv "${work}.new" "$work"

if [[ "$dry_run" -eq 1 ]]; then
  echo "# dry-run — would write: $secrets_file" >&2
  cat "$work"
else
  mkdir -p "$(dirname "$secrets_file")"
  umask 077
  cp "$work" "$secrets_file"
  chmod 600 "$secrets_file" 2>/dev/null || true
  echo "updated $secrets_file" >&2
fi

cat <<EOF
# break-glass bearer (store offline; same value is what the server checks)
ATELIER_BREAKGLASS_KEY=${key}
EOF
