#!/usr/bin/env bash
# Restore the gate's bare backend git (canonical.git) under atelier-app from
# a backup snapshot made by backup-canonical-git.sh.
#
# Portable: bash + git + coreutils; podman used only when present (service
# stop/start around the swap). Dry-run by default — nothing is touched
# without --yes.
#
# Usage (repo root):
#   ./scripts/restore-canonical-git.sh                # plan only (dry-run)
#   ./scripts/restore-canonical-git.sh --from latest  # still dry-run
#   ./scripts/restore-canonical-git.sh --from latest --yes
#   ./scripts/restore-canonical-git.sh --from "$APP_DIR/backups/canonical/canonical-20261218T155607Z.git" --yes
#
# Safety design:
#   - snapshot is validated (bare + git fsck) BEFORE anything is touched
#   - the LIVE store is mirror-cloned to canonical-pre-restore-<ts>.git
#     first — the restore is reversible with this same script
#   - refuses when live HEAD == snapshot HEAD (nothing to restore)
#   - numeric uid:gid of the live store is captured and re-applied after the
#     copy (Podman uid-remap keeps the volume container-owned)
#   - the worktree is left alone: the API's ensureInventory syncs it to the
#     restored bare on next boot (existing heal path)
#
# Env (same as backup): APP_DIR / deploy.env; BACKUP_SOURCE, BACKUP_DIR,
# ATELIER_DATA_DIR / ATELIER_GIT_BARE, plus CONTAINERS to override the
# default stop/start list ("atelier-container atelier-nginx").

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
APP_DIR="${APP_DIR:-${REPO_ROOT}/../atelier-app}"
APP_DIR="${APP_DIR/#\~/$HOME}"

DRY_RUN=1
FROM=""
YES=0
CONTAINERS="${CONTAINERS:-atelier-container atelier-nginx}"

usage() {
  sed -n '1,30p' "$0"
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --from)
      FROM="${2:?missing value for --from}"
      shift 2
      ;;
    --yes)
      YES=1
      shift
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --app-dir)
      APP_DIR="${2:?missing value for --app-dir}"
      APP_DIR="${APP_DIR/#\~/$HOME}"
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

DATA_DIR="${ATELIER_DATA_DIR:-${APP_DIR}/data}"
BACKUP_SOURCE="${BACKUP_SOURCE:-${ATELIER_GIT_BARE:-${DATA_DIR}/canonical.git}}"
BACKUP_DIR="${BACKUP_DIR:-${APP_DIR}/backups/canonical}"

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

if ! command -v git >/dev/null 2>&1; then
  echo "git is required" >&2
  exit 1
fi

# Same safe.directory scoping as the backup script (container-owned volume).
git_safe() {
  git -c "safe.directory=${BACKUP_SOURCE}" -c "safe.directory=*" "$@"
}

if ! [[ -d "$BACKUP_SOURCE" ]]; then
  echo "missing live store: $BACKUP_SOURCE" >&2
  exit 1
fi

# --- 1. pick the snapshot -----------------------------------------------------
if [[ -z "$FROM" || "$FROM" == "latest" ]]; then
  # newest = last in lexicographic order; canonical-2*.git excludes
  # pre-restore mirrors (canonical-pre-restore-*)
  mapfile -t SNAPSHOTS < <(find "$BACKUP_DIR" -mindepth 1 -maxdepth 1 -type d -name 'canonical-2*.git' | sort)
  if [[ "${#SNAPSHOTS[@]}" -eq 0 ]]; then
    echo "no snapshots under $BACKUP_DIR (run scripts/backup-canonical-git.sh first)" >&2
    exit 1
  fi
  SNAPSHOT="${SNAPSHOTS[${#SNAPSHOTS[@]}-1]}"
else
  SNAPSHOT="${FROM/#\~/$HOME}"
fi

if ! [[ -d "$SNAPSHOT" ]]; then
  echo "snapshot not found: $SNAPSHOT" >&2
  exit 1
fi
if ! git_safe -C "$SNAPSHOT" rev-parse --is-bare-repository 2>/dev/null | grep -q true; then
  echo "snapshot is not a bare git repository: $SNAPSHOT" >&2
  exit 1
fi

echo "==> fsck snapshot (may take a moment on large stores)"
if ! git_safe -C "$SNAPSHOT" fsck --no-progress --no-dangling >/dev/null 2>&1; then
  echo "snapshot failed git fsck — refusing to restore a suspect store: $SNAPSHOT" >&2
  exit 1
fi

LIVE_HEAD="$(git_safe -C "$BACKUP_SOURCE" rev-parse HEAD 2>/dev/null || echo unknown)"
SNAP_HEAD="$(git_safe -C "$SNAPSHOT" rev-parse HEAD 2>/dev/null || echo unknown)"

if [[ "$LIVE_HEAD" == "$SNAP_HEAD" ]]; then
  echo "live HEAD == snapshot HEAD ($SNAP_HEAD) — nothing to restore"
  exit 0
fi

STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
PRE_RESTORE="${BACKUP_DIR}/canonical-pre-restore-${STAMP}.git"

echo "==> APP_DIR:        $APP_DIR"
echo "==> live store:     $BACKUP_SOURCE (HEAD ${LIVE_HEAD})"
echo "==> snapshot:       $SNAPSHOT (HEAD ${SNAP_HEAD})"
echo "==> pre-restore mirror: $PRE_RESTORE"
echo "==> containers:     ${CONTAINERS} (stop -> swap -> start)"

if [[ "$YES" -ne 1 ]]; then
  echo
  echo "[dry-run] nothing touched. Re-run with --yes to apply."
  exit 0
fi

# --- 2. reversibility first: mirror the LIVE store ----------------------------
mkdir -p "$BACKUP_DIR"
PRE_PARTIAL="${PRE_RESTORE}.partial.$$"
rm -rf "$PRE_PARTIAL"
git_safe clone --mirror -- "$BACKUP_SOURCE" "$PRE_PARTIAL"
mv "$PRE_PARTIAL" "$PRE_RESTORE"
echo "wrote pre-restore mirror: $PRE_RESTORE (rollback with --from $PRE_RESTORE)"

# --- 3. stop the service (skip gracefully when podman/containers are absent) --
if command -v podman >/dev/null 2>&1 && podman ps -a --format '{{.Names}}' 2>/dev/null | grep -q atelier; then
  for c in $CONTAINERS; do
    if podman ps -a --format '{{.Names}}' | grep -qx "$c"; then
      echo "stopping: $c"
      podman stop "$c" >/dev/null
    fi
  done
else
  echo "podman/atelier containers not present — assuming the service is already down"
fi

# --- 4. swap with ownership preservation ---------------------------------------
# Podman uid-remap keeps the volume container-owned: capture the numeric
# uid:gid of the live store and re-apply it to the restored copy.
LIVE_UID="$(stat -c '%u' "$BACKUP_SOURCE")"
LIVE_GID="$(stat -c '%g' "$BACKUP_SOURCE")"

ASIDE="${BACKUP_SOURCE}.pre-restore.$$"
mv "$BACKUP_SOURCE" "$ASIDE"
cp -a "$SNAPSHOT" "$BACKUP_SOURCE"
chown -R "$LIVE_UID:$LIVE_GID" "$BACKUP_SOURCE"
rm -rf "$ASIDE"

RESTORED_HEAD="$(git_safe -C "$BACKUP_SOURCE" rev-parse HEAD)"
if [[ "$RESTORED_HEAD" != "$SNAP_HEAD" ]]; then
  echo "ERROR: restored HEAD $RESTORED_HEAD != snapshot HEAD $SNAP_HEAD" >&2
  echo "The pre-restore mirror is untouched: $PRE_RESTORE" >&2
  exit 1
fi
echo "restored: $BACKUP_SOURCE (HEAD $RESTORED_HEAD)"

# --- 5. restart + liveness ------------------------------------------------------
if command -v podman >/dev/null 2>&1 && podman ps -a --format '{{.Names}}' 2>/dev/null | grep -q atelier; then
  for c in $CONTAINERS; do
    if podman ps -a --format '{{.Names}}' | grep -qx "$c"; then
      echo "starting: $c"
      podman start "$c" >/dev/null
    fi
  done
  sleep 2
  DOMAIN="${DOMAIN:-domain-not-set.example.com}"
  APP_PORT="${APP_PORT:-8787}"
  if curl -fsSk --resolve "${DOMAIN}:${APP_PORT}:127.0.0.1" "https://${DOMAIN}:${APP_PORT}/health" >/dev/null 2>&1 \
     || curl -fsSk "http://127.0.0.1:${APP_PORT}/health" >/dev/null 2>&1; then
    echo "service healthy after restore"
  else
    echo "WARNING: service did not answer /health — check podman logs atelier-container" >&2
    exit 1
  fi
fi

echo "==> done. Rollback: ./scripts/restore-canonical-git.sh --from $PRE_RESTORE --yes"
