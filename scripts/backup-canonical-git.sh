#!/usr/bin/env bash
# Snapshot the gate's bare backend git (canonical.git) under atelier-app.
#
# Portable: bash + git + coreutils only. No systemd/cron/rsync/podman.
# Paths and retention come from APP_DIR / deploy.env (same host tree as deploy).
#
# Usage (repo root):
#   ./scripts/backup-canonical-git.sh
#   ./scripts/backup-canonical-git.sh --dry-run
#   APP_DIR=/path/to/atelier-app ./scripts/backup-canonical-git.sh
#   ./scripts/backup-canonical-git.sh --keep 14
#
# Env (defaults; overridable in $APP_DIR/deploy.env):
#   APP_DIR         Runtime tree (default: <repo>/../atelier-app)
#   BACKUP_SOURCE   Bare repo to copy (default: $APP_DIR/data/canonical.git)
#   BACKUP_DIR      Snapshot parent (default: $APP_DIR/backups/canonical)
#   BACKUP_KEEP     Timestamped mirrors to retain (default: 7)
#   ATELIER_DATA_DIR / ATELIER_GIT_BARE  Alternate source resolution (like the API)

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
APP_DIR="${APP_DIR:-${REPO_ROOT}/../atelier-app}"
APP_DIR="${APP_DIR/#\~/$HOME}"

DRY_RUN=0
KEEP_OVERRIDE=""

usage() {
  sed -n '1,28p' "$0"
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --app-dir)
      APP_DIR="${2:?missing value for --app-dir}"
      APP_DIR="${APP_DIR/#\~/$HOME}"
      shift 2
      ;;
    --keep)
      KEEP_OVERRIDE="${2:?missing value for --keep}"
      shift 2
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

# Resolve .. segments for stable logs / relative-path joining.
if [[ -d "$APP_DIR" ]]; then
  APP_DIR="$(cd "$APP_DIR" && pwd)"
fi

if [[ -f "${APP_DIR}/deploy.env" ]]; then
  # shellcheck disable=SC1091
  set -a
  # shellcheck source=/dev/null
  source "${APP_DIR}/deploy.env"
  set +a
fi

if [[ -n "$KEEP_OVERRIDE" ]]; then
  BACKUP_KEEP="$KEEP_OVERRIDE"
fi

BACKUP_KEEP="${BACKUP_KEEP:-7}"
DATA_DIR="${ATELIER_DATA_DIR:-${APP_DIR}/data}"
BACKUP_SOURCE="${BACKUP_SOURCE:-${ATELIER_GIT_BARE:-${DATA_DIR}/canonical.git}}"
BACKUP_DIR="${BACKUP_DIR:-${APP_DIR}/backups/canonical}"

# Relative paths in deploy.env are host-portable: resolve against APP_DIR, not cwd.
resolve_app_path() {
  local p="$1"
  case "$p" in
    /*) printf '%s' "$p" ;;
    ~*) printf '%s' "${p/#\~/$HOME}" ;;
    *) printf '%s' "${APP_DIR}/${p}" ;;
  esac
}
DATA_DIR="$(resolve_app_path "$DATA_DIR")"
BACKUP_SOURCE="$(resolve_app_path "$BACKUP_SOURCE")"
BACKUP_DIR="$(resolve_app_path "$BACKUP_DIR")"

if ! [[ "$BACKUP_KEEP" =~ ^[1-9][0-9]*$ ]]; then
  echo "BACKUP_KEEP must be a positive integer (got: ${BACKUP_KEEP})" >&2
  exit 2
fi

if ! command -v git >/dev/null 2>&1; then
  echo "git is required" >&2
  exit 1
fi

if [[ ! -d "$BACKUP_SOURCE" ]]; then
  echo "missing backup source: $BACKUP_SOURCE" >&2
  echo "Expected the bare gate repo under \$APP_DIR/data (run the API once, or set BACKUP_SOURCE)." >&2
  exit 1
fi

# Container-owned data/ (Podman uid remap) trips "dubious ownership". Scope
# safe.directory to this process only — never write host ~/.gitconfig.
git_safe() {
  git -c "safe.directory=${BACKUP_SOURCE}" -c "safe.directory=*" "$@"
}

if ! git_safe -C "$BACKUP_SOURCE" rev-parse --is-bare-repository >/dev/null 2>&1; then
  echo "BACKUP_SOURCE is not a git repository: $BACKUP_SOURCE" >&2
  exit 1
fi
if [[ "$(git_safe -C "$BACKUP_SOURCE" rev-parse --is-bare-repository)" != "true" ]]; then
  echo "BACKUP_SOURCE must be a bare repo (got non-bare): $BACKUP_SOURCE" >&2
  exit 1
fi

STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
DEST="${BACKUP_DIR}/canonical-${STAMP}.git"
PARTIAL="${DEST}.partial.$$"

echo "==> APP_DIR:        $APP_DIR"
echo "==> BACKUP_SOURCE:  $BACKUP_SOURCE"
echo "==> BACKUP_DIR:     $BACKUP_DIR"
echo "==> BACKUP_KEEP:    $BACKUP_KEEP"
echo "==> snapshot:       $DEST"

if [[ "$DRY_RUN" -eq 1 ]]; then
  echo "[dry-run] git clone --mirror -- $BACKUP_SOURCE $DEST"
  echo "[dry-run] prune mirrors older than newest ${BACKUP_KEEP}"
  exit 0
fi

mkdir -p "$BACKUP_DIR"
rm -rf "$PARTIAL"

# Mirror clone is consistent enough for incident recovery and needs only git.
git_safe clone --mirror -- "$BACKUP_SOURCE" "$PARTIAL"
HEAD_SHA="$(git_safe -C "$PARTIAL" rev-parse HEAD 2>/dev/null || true)"
mv "$PARTIAL" "$DEST"

echo "wrote: $DEST${HEAD_SHA:+ (HEAD ${HEAD_SHA})}"

# Retain newest BACKUP_KEEP snapshots (canonical-2*.git — the date-stamped
# mirrors; canonical-pre-restore-*.git rollback mirrors are NEVER pruned).
mapfile -t EXISTING < <(find "$BACKUP_DIR" -mindepth 1 -maxdepth 1 -type d -name 'canonical-2*.git' | sort)
COUNT="${#EXISTING[@]}"
if (( COUNT > BACKUP_KEEP )); then
  REMOVE_COUNT=$((COUNT - BACKUP_KEEP))
  for old in "${EXISTING[@]:0:REMOVE_COUNT}"; do
    echo "prune: $old"
    rm -rf "$old"
  done
fi

REMAINING="$(find "$BACKUP_DIR" -mindepth 1 -maxdepth 1 -type d -name 'canonical-2*.git' | wc -l | tr -d ' ')"
echo "==> done (${REMAINING} snapshot(s) under ${BACKUP_DIR})"
