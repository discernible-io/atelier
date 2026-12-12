#!/usr/bin/env bash
# Generate an atelier API key for an actor (plaintext once + sha256 hash line).
#
# Usage:
#   ./scripts/gen-api-key.sh <actor>
#   ./scripts/gen-api-key.sh alice
#
# Prints:
#   - plaintext (show once; store offline)
#   - ATELIER_API_KEYS fragment: actor=sha256:<hex>
#   - optional ATELIER_USERS hint
#
# Hash is SHA-256 UTF-8 hex (legacy line; prefer kdf=scrypt via npm run hash-api-key).
set -euo pipefail

actor="${1:-}"
if [[ -z "$actor" || "$actor" == "-h" || "$actor" == "--help" ]]; then
  cat <<'EOF' >&2
Usage: ./scripts/gen-api-key.sh <actor>

Example:
  ./scripts/gen-api-key.sh alice
  # then add the sha256 line into secrets.env / ATELIER_API_KEYS
  # and ensure actor is listed in ATELIER_USERS
EOF
  exit 2
fi

if [[ ! "$actor" =~ ^[A-Za-z][A-Za-z0-9_.]*$ ]]; then
  echo "invalid actor id: $actor (use letters/digits/_. only — no '-'; peer-card ids are {actor}-{word}-{word})" >&2
  exit 1
fi

plaintext="$(openssl rand -hex 32)"
digest="$(printf '%s' "$plaintext" | openssl dgst -sha256 -hex | awk '{print $NF}')"
fragment="${actor}=sha256:${digest}"

cat <<EOF
# atelier API key for actor=${actor}
# Store plaintext offline once; commit/deploy only the sha256 line.

plaintext=${plaintext}
ATELIER_API_KEYS_FRAGMENT=${fragment}

# Ensure allowlist includes the actor, e.g.:
#   ATELIER_USERS=…,${actor}
#
# To append into a secrets file:
#   ./scripts/add-api-key.sh ${actor} --secrets-file ~/atelier-app/secrets/secrets.env
#   (or pass --plaintext '${plaintext}' to reuse this key)
EOF
