#!/usr/bin/env bash
# Generate (or reuse) an API key and add actor to a secrets.env file.
#
# Usage:
#   ./scripts/add-api-key.sh <actor> --secrets-file PATH
#   ./scripts/add-api-key.sh <actor> --secrets-file PATH --plaintext <key>
#   ./scripts/add-api-key.sh <actor> --secrets-file PATH --dry-run
#
# Updates (creates file if missing, mode 0600):
#   ATELIER_USERS      — ensures <actor> is listed
#   ATELIER_API_KEYS   — sets/replaces actor=sha256:<hex>
#
# Prints plaintext once on stdout (unless --plaintext was provided and
# ATELIER_PRINT_PLAINTEXT=0). Restart the atelier API after editing secrets.
set -euo pipefail

actor=""
secrets_file=""
plaintext=""
dry_run=0
print_plaintext=1

usage() {
  cat <<'EOF' >&2
Usage: ./scripts/add-api-key.sh <actor> --secrets-file PATH [--plaintext KEY] [--dry-run]

Examples:
  ./scripts/add-api-key.sh carol --secrets-file ~/atelier-app/secrets/secrets.env
  ./scripts/add-api-key.sh carol --secrets-file ./secrets.env --dry-run
EOF
  exit 2
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --secrets-file)
      secrets_file="${2:-}"
      shift 2
      ;;
    --plaintext)
      plaintext="${2:-}"
      shift 2
      ;;
    --dry-run)
      dry_run=1
      shift
      ;;
    -h|--help)
      usage
      ;;
    -*)
      echo "unknown flag: $1" >&2
      usage
      ;;
    *)
      if [[ -z "$actor" ]]; then
        actor="$1"
        shift
      else
        echo "unexpected arg: $1" >&2
        usage
      fi
      ;;
  esac
done

[[ -n "$actor" && -n "$secrets_file" ]] || usage
if [[ ! "$actor" =~ ^[A-Za-z][A-Za-z0-9_.]*$ ]]; then
  echo "invalid actor id: $actor (letters/digits/_. only — no '-')" >&2
  exit 1
fi

if [[ -z "$plaintext" ]]; then
  plaintext="$(openssl rand -hex 32)"
fi
digest="$(printf '%s' "$plaintext" | openssl dgst -sha256 -hex | awk '{print $NF}')"
fragment="${actor}=sha256:${digest}"

tmpdir="$(mktemp -d)"
trap 'rm -rf "$tmpdir"' EXIT
work="${tmpdir}/secrets.env"

if [[ -f "$secrets_file" ]]; then
  cp "$secrets_file" "$work"
else
  : >"$work"
fi

# --- ATELIER_USERS ---
if grep -qE '^ATELIER_USERS=' "$work"; then
  users_line="$(grep -E '^ATELIER_USERS=' "$work" | tail -n1)"
  users_val="${users_line#ATELIER_USERS=}"
  IFS=',' read -r -a users_arr <<<"$users_val"
  found=0
  for u in "${users_arr[@]}"; do
    u_trim="$(echo "$u" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')"
    if [[ "$u_trim" == "$actor" ]]; then
      found=1
      break
    fi
  done
  if [[ "$found" -eq 0 ]]; then
    if [[ -z "$users_val" || "$users_val" =~ ^[[:space:]]*$ ]]; then
      new_users="$actor"
    else
      new_users="${users_val%,},${actor}"
    fi
    # portable sed in-place via temp
    grep -vE '^ATELIER_USERS=' "$work" >"${work}.new" || true
    printf 'ATELIER_USERS=%s\n' "$new_users" >>"${work}.new"
    mv "${work}.new" "$work"
  fi
else
  printf 'ATELIER_USERS=%s\n' "$actor" >>"$work"
fi

# --- ATELIER_API_KEYS: drop existing actor=… then append hashed fragment ---
if grep -qE '^ATELIER_API_KEYS=' "$work"; then
  keys_line="$(grep -E '^ATELIER_API_KEYS=' "$work" | tail -n1)"
  keys_val="${keys_line#ATELIER_API_KEYS=}"
  new_parts=()
  IFS=',' read -r -a key_arr <<<"$keys_val"
  for part in "${key_arr[@]}"; do
    part_trim="$(echo "$part" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')"
    [[ -z "$part_trim" ]] && continue
    case "$part_trim" in
      "${actor}="*) ;;
      *) new_parts+=("$part_trim") ;;
    esac
  done
  new_parts+=("$fragment")
  new_keys="$(IFS=','; echo "${new_parts[*]}")"
  grep -vE '^ATELIER_API_KEYS=' "$work" >"${work}.new" || true
  printf 'ATELIER_API_KEYS=%s\n' "$new_keys" >>"${work}.new"
  mv "${work}.new" "$work"
else
  printf 'ATELIER_API_KEYS=%s\n' "$fragment" >>"$work"
fi

if [[ "$dry_run" -eq 1 ]]; then
  echo "# dry-run — would write: $secrets_file" >&2
  cat "$work"
else
  mkdir -p "$(dirname "$secrets_file")"
  umask 077
  cp "$work" "$secrets_file"
  chmod 600 "$secrets_file" 2>/dev/null || true
  echo "updated $secrets_file" >&2
  echo "restart atelier so ATELIER_USERS / ATELIER_API_KEYS reload" >&2
fi

if [[ "${ATELIER_PRINT_PLAINTEXT:-1}" != "0" && "$print_plaintext" -eq 1 ]]; then
  cat <<EOF
# plaintext for ${actor} (save once; not written to secrets file)
plaintext=${plaintext}
fragment=${fragment}
EOF
fi
