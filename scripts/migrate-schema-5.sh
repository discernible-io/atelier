#!/usr/bin/env bash
# Rewrite the atelier-app git backend to the 5.0.0 stored schema.
#
# Dry-run by default. --yes:
#   1. mirror-clone canonical.git to a never-pruned backup
#   2. stop local atelier containers if they are running
#   3. rewrite work/ teams/ meta/ markdown and push to canonical.git
#
# Existing Closed teams stay Closed. Historical WORKFLOW changelog text is kept.
#
# Usage (repo root):
#   ./scripts/migrate-schema-5.sh
#   ./scripts/migrate-schema-5.sh --yes
#   APP_DIR=/path/to/atelier-app ./scripts/migrate-schema-5.sh --yes
#
# Rollback:
#   ./scripts/restore-canonical-git.sh --from <printed snapshot> --yes

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
APP_DIR="${APP_DIR:-${REPO_ROOT}/../atelier-app}"
APP_DIR="${APP_DIR/#\~/$HOME}"
YES=0
DATA_OVERRIDE=""
CONTAINERS="${CONTAINERS:-atelier-container atelier-nginx}"

usage() {
  sed -n '1,22p' "$0"
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --yes) YES=1; shift ;;
    --dry-run) YES=0; shift ;;
    --app-dir)
      APP_DIR="${2:?missing value for --app-dir}"
      APP_DIR="${APP_DIR/#\~/$HOME}"
      shift 2
      ;;
    --data)
      DATA_OVERRIDE="${2:?missing value for --data}"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "unknown arg: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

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

DATA_DIR="${DATA_OVERRIDE:-${ATELIER_DATA_DIR:-${APP_DIR}/data}}"
case "$DATA_DIR" in
  /*) ;;
  ~*) DATA_DIR="${DATA_DIR/#\~/$HOME}" ;;
  *) DATA_DIR="${APP_DIR}/${DATA_DIR}" ;;
esac

BARE="${DATA_DIR}/canonical.git"
WORKTREE="${DATA_DIR}/worktree"
BACKUP_DIR="${BACKUP_DIR:-${APP_DIR}/backups/canonical}"
case "$BACKUP_DIR" in
  /*) ;;
  ~*) BACKUP_DIR="${BACKUP_DIR/#\~/$HOME}" ;;
  *) BACKUP_DIR="${APP_DIR}/${BACKUP_DIR}" ;;
esac

git_safe() {
  git -c "safe.directory=*" "$@"
}

if [[ ! -d "$BARE" || ! -d "$WORKTREE" ]]; then
  echo "missing store: $BARE or $WORKTREE" >&2
  exit 1
fi

need_unshare=0
if [[ ! -w "$WORKTREE" || ! -w "$BARE" ]]; then
  need_unshare=1
fi

run_tsx() {
  if [[ "$need_unshare" -eq 1 ]]; then
    if ! command -v podman >/dev/null 2>&1; then
      echo "store is not writable and podman is missing" >&2
      exit 1
    fi
    podman unshare npx --prefix "$REPO_ROOT" tsx "$REPO_ROOT/scripts/migrate-schema-5.ts" "$@"
  else
    npx --prefix "$REPO_ROOT" tsx "$REPO_ROOT/scripts/migrate-schema-5.ts" "$@"
  fi
}

echo "==> APP_DIR:   $APP_DIR"
echo "==> data:      $DATA_DIR"
echo "==> HEAD:      $(git_safe -C "$BARE" rev-parse HEAD)"

if [[ "$YES" -ne 1 ]]; then
  run_tsx --data "$DATA_DIR"
  exit 0
fi

STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
DEST="${BACKUP_DIR}/canonical-pre-schema-5.0.0-${STAMP}.git"
PARTIAL="${DEST}.partial.$$"
mkdir -p "$BACKUP_DIR"
rm -rf "$PARTIAL"
echo "==> backup:    $DEST"
git_safe clone --mirror -- "$BARE" "$PARTIAL"
if ! git_safe -C "$PARTIAL" fsck --no-progress --no-dangling >/dev/null 2>&1; then
  echo "backup failed git fsck — refusing to migrate" >&2
  rm -rf "$PARTIAL"
  exit 1
fi
mv "$PARTIAL" "$DEST"
echo "wrote backup: $DEST"

STOPPED=()
DEFAULT_DATA="$(cd "$APP_DIR" && pwd)/data"
LIVE_DATA=0
if [[ "$DATA_DIR" == "$DEFAULT_DATA" || "$DATA_DIR" == "${APP_DIR}/data" ]]; then
  LIVE_DATA=1
fi
if [[ "$LIVE_DATA" -eq 1 ]] && command -v podman >/dev/null 2>&1; then
  for c in $CONTAINERS; do
    if podman ps --format '{{.Names}}' 2>/dev/null | grep -qx "$c"; then
      echo "stopping: $c"
      podman stop "$c" >/dev/null
      STOPPED+=("$c")
    fi
  done
fi

if [[ ! -f "${REPO_ROOT}/dist/git/pre-receive-cli.js" ]]; then
  echo "==> building host pre-receive CLI"
  (cd "$REPO_ROOT" && npm run build)
fi

set +e
run_tsx --data "$DATA_DIR" --yes
RC=$?
set -e

if [[ "$RC" -ne 0 ]]; then
  echo "migration failed. Backup is untouched: $DEST" >&2
  echo "Rollback: ./scripts/restore-canonical-git.sh --from $DEST --yes" >&2
  exit "$RC"
fi

echo "==> done. Backup: $DEST"
echo "    Next: ./scripts/deploy-local-podman.sh"
echo "    Rollback: ./scripts/restore-canonical-git.sh --from $DEST --yes"
if [[ "${#STOPPED[@]}" -gt 0 ]]; then
  echo "    Containers left stopped: ${STOPPED[*]}"
fi
