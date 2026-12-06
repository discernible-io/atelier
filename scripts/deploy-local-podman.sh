#!/usr/bin/env bash
# Local Podman deploy for atelier — mirrors .github/workflows/deploy.yml on this host.
# GitHub Actions builds/pushes GHCR images; locally we build the same image refs
# without pushing, or pull them with PULL_FROM_GHCR=1.
#
# Usage (repo root):
#   ./scripts/deploy-local-podman.sh
#   TARGET=main ./scripts/deploy-local-podman.sh
#   ./scripts/deploy-local-podman.sh --skip-build
#   ./scripts/deploy-local-podman.sh --skip-ci
#   ./scripts/deploy-local-podman.sh --skip-enforce
#
# Env (defaults mirror deploy.yml env: block):
#   APP_DIR                  App data root (default: ~/atelier-app)
#   APP_PORT                 Host/pod port (default: 8787)
#   POD_NAME                 Pod name (default: atelier-pod)
#   APP_CONTAINER_NAME       API container (default: atelier-container)
#   TARGET                   development or main (default: current git branch)
#   GITHUB_SHA / LOCAL_TAG   Image tag (default: full git SHA, matching github.sha)
#   GITHUB_REPOSITORY        owner/repo for GHCR image name (default: from git remote origin)
#   GITHUB_ACTOR             GHCR username for PULL_FROM_GHCR=1 (default: current user)
#   GHCR_PULL_TOKEN          GHCR token for PULL_FROM_GHCR=1
#   HEALTH_CHECK_TIMEOUT     Seconds (default: 120)
#   HEALTH_CHECK_INTERVAL    Seconds (default: 5)
#   PULL_FROM_GHCR           When 1, skip local build and podman pull from ghcr.io
#   REGISTRY                 Default: ghcr.io
#   REPO_ROOT                Git repo root (default: parent of this script)
#   TRACE                    Set to 1 to enable shell trace

set -euo pipefail
[[ "${TRACE:-0}" == 1 ]] && set -x

SKIP_BUILD=0
SKIP_CI=0
SKIP_ENFORCE=0
for arg in "$@"; do
  case "$arg" in
    --skip-build) SKIP_BUILD=1 ;;
    --skip-ci) SKIP_CI=1 ;;
    --skip-enforce) SKIP_ENFORCE=1 ;;
    -h|--help)
      sed -n '1,32p' "$0"
      exit 0
      ;;
  esac
done

REPO_ROOT="${REPO_ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
APP_DIR="${APP_DIR:-$HOME/atelier-app}"
APP_DIR="${APP_DIR/#\~/$HOME}"

APP_PORT="${APP_PORT:-8787}"
POD_NAME="${POD_NAME:-atelier-pod}"
APP_CONTAINER_NAME="${APP_CONTAINER_NAME:-atelier-container}"
HEALTH_CHECK_TIMEOUT="${HEALTH_CHECK_TIMEOUT:-120}"
HEALTH_CHECK_INTERVAL="${HEALTH_CHECK_INTERVAL:-5}"
REGISTRY="${REGISTRY:-ghcr.io}"
PULL_FROM_GHCR="${PULL_FROM_GHCR:-0}"
GITHUB_ACTOR="${GITHUB_ACTOR:-${USER:-github-actions}}"

resolve_target() {
  if [[ -n "${TARGET:-}" ]]; then
    printf '%s' "$TARGET"
    return
  fi
  local branch
  branch="$(git -C "$REPO_ROOT" rev-parse --abbrev-ref HEAD 2>/dev/null || echo development)"
  case "$branch" in
    main) printf '%s' main ;;
    development) printf '%s' development ;;
    *)
      echo "Note: git branch '${branch}' → TARGET=development (set TARGET=main for main config)" >&2
      printf '%s' development
      ;;
  esac
}
TARGET="$(resolve_target)"

if command -v git >/dev/null 2>&1 && git -C "$REPO_ROOT" rev-parse HEAD >/dev/null 2>&1; then
  DEFAULT_GITHUB_SHA="$(git -C "$REPO_ROOT" rev-parse HEAD)"
else
  DEFAULT_GITHUB_SHA="local"
fi
GITHUB_SHA="${GITHUB_SHA:-${LOCAL_TAG:-$DEFAULT_GITHUB_SHA}}"

case "$TARGET" in
  development) API_NODE_ENV="development" ;;
  main) API_NODE_ENV="main" ;;
  *)
    echo "TARGET must be 'development' or 'main' (got: $TARGET)" >&2
    exit 1
    ;;
esac

github_repository_from_origin() {
  local url origin
  origin="$(git -C "$REPO_ROOT" config --get remote.origin.url 2>/dev/null)" || return 1
  case "$origin" in
    git@github.com:*.git) url="${origin#git@github.com:}"; url="${url%.git}" ;;
    https://github.com/*.git) url="${origin#https://github.com/}"; url="${url%.git}" ;;
    *) return 1 ;;
  esac
  printf '%s' "$url"
}

GITHUB_REPOSITORY="${GITHUB_REPOSITORY:-$(github_repository_from_origin || echo discernible-io/atelier)}"
APP_IMAGE_NAME="${APP_IMAGE_NAME:-${GITHUB_REPOSITORY}}"
APP_IMAGE="${REGISTRY}/${APP_IMAGE_NAME}:${GITHUB_SHA}"
APP_IMAGE_LATEST="${REGISTRY}/${APP_IMAGE_NAME}:latest"
APP_IMAGE_LOCAL="localhost/atelier:${GITHUB_SHA}"

SECRETS_FILE="${APP_DIR}/secrets/secrets.env"

cd "$REPO_ROOT"

ensure_secrets() {
  if [[ ! -f "$SECRETS_FILE" ]]; then
    echo "Missing secrets file: $SECRETS_FILE" >&2
    echo "Create it (mode 0600) with runtime env (ATELIER_USERS, ATELIER_API_KEYS, …)." >&2
    echo "See docs/deploy.md." >&2
    exit 1
  fi
  chmod 600 "$SECRETS_FILE" || true
}

# Mirrors workflow: Enforce minimum package age
enforce_minimum_package_age() {
  echo "==> Enforce minimum package age (deploy.yml)"
  node "${REPO_ROOT}/scripts/enforce-minimum-package-age.mjs"
}

# Optional local CI slice (lighter than full Actions; skip with --skip-ci)
ci_validate() {
  echo "==> Local CI validation (npm ci / check / typecheck / build / test)"
  if ! command -v node >/dev/null 2>&1 || ! command -v npm >/dev/null 2>&1; then
    echo "node and npm are required for CI validation (or pass --skip-ci)" >&2
    exit 1
  fi
  npm ci
  npm audit --omit=dev --audit-level=high
  npm run check
  npm run typecheck
  npm run build
  npm test
}

# Mirrors workflow job: build-images (local podman build instead of GHCR push)
build_images() {
  echo "==> build-images (local podman build; deploy.yml uses Dockerfile)"
  podman build \
    -f ./Dockerfile \
    -t "$APP_IMAGE" \
    -t "$APP_IMAGE_LOCAL" \
    "$REPO_ROOT"
  if [[ "$TARGET" == "main" ]]; then
    podman tag "$APP_IMAGE" "$APP_IMAGE_LATEST"
  fi
}

# Mirrors workflow step: Enable systemd linger for rootless Podman
ensure_podman_linger() {
  echo "==> Enable systemd linger (deploy.yml)"
  DEPLOY_USER="${DEPLOY_USER:-$(id -un)}" bash "${REPO_ROOT}/scripts/ensure-podman-linger.sh"
}

# Mirrors workflow step: Setup directories and login to GHCR
setup_directories() {
  echo "==> Setup directories (deploy.yml)"
  ensure_podman_linger
  mkdir -p "${APP_DIR}"/{logs,data,secrets}
  chmod 750 "${APP_DIR}/secrets" || true
  ensure_secrets

  if [[ "$PULL_FROM_GHCR" == 1 ]]; then
    if [[ -n "${GHCR_PULL_TOKEN:-}" ]]; then
      printf '%s\n' "$GHCR_PULL_TOKEN" | podman login "$REGISTRY" -u "$GITHUB_ACTOR" --password-stdin
    elif ! podman login "$REGISTRY" --get-login >/dev/null 2>&1; then
      echo "PULL_FROM_GHCR=1 requires GHCR_PULL_TOKEN or: podman login ${REGISTRY}" >&2
      exit 1
    fi
  fi
}

# Mirrors workflow step: Deploy containers (API only; no nginx yet)
deploy_containers() {
  echo "==> Deploy containers (deploy.yml)"
  set -euo pipefail

  local image
  if [[ "$PULL_FROM_GHCR" == 1 ]]; then
    image="$APP_IMAGE"
    podman pull "$image"
  else
    image="$APP_IMAGE"
    if ! podman image exists "$image"; then
      if podman image exists "$APP_IMAGE_LOCAL"; then
        image="$APP_IMAGE_LOCAL"
      else
        echo "Missing image: $APP_IMAGE (and $APP_IMAGE_LOCAL)" >&2
        exit 1
      fi
    fi
  fi

  cd "$APP_DIR"

  podman pod exists "$POD_NAME" && podman pod rm -f "$POD_NAME" || true

  podman pod create --name "$POD_NAME" -p "${APP_PORT}:${APP_PORT}"

  mkdir -p "${APP_DIR}/logs" "${APP_DIR}/data"
  chmod 755 "${APP_DIR}/logs" || true
  # Runtime image runs as nodeuser uid/gid 1000; map host binds into that userns.
  podman unshare chown -R 1000:1000 "${APP_DIR}/data" "${APP_DIR}/logs" || true

  podman run -d \
    --log-driver=k8s-file \
    --pod "$POD_NAME" \
    --name "$APP_CONTAINER_NAME" \
    --restart=unless-stopped \
    --env-file "$SECRETS_FILE" \
    -e "NODE_ENV=${API_NODE_ENV}" \
    -e "ATELIER_DATA_DIR=/data" \
    -e "ATELIER_PORT=${APP_PORT}" \
    -v "${APP_DIR}/data:/data:Z" \
    -v "${APP_DIR}/logs:/app/logs:Z" \
    "$image"

  podman container exists "$APP_CONTAINER_NAME"
  podman inspect "$APP_CONTAINER_NAME" --format '{{.State.Status}}' | grep -E 'running|created'
  podman ps -a
  podman logs "$APP_CONTAINER_NAME" || true
}

# Mirrors workflow step: Health check (HTTP on APP_PORT; no TLS sidecar yet)
health_check() {
  echo "==> Health check (deploy.yml)"
  local health_url="http://127.0.0.1:${APP_PORT}/health"
  echo "Probing: ${health_url}"

  local elapsed=0
  local max_attempts=$((HEALTH_CHECK_TIMEOUT / HEALTH_CHECK_INTERVAL))
  while [[ $elapsed -lt $HEALTH_CHECK_TIMEOUT ]]; do
    if curl -sf -m 5 "${health_url}" 2>/dev/null | grep -q '"status"'; then
      echo "Service is healthy"
      return 0
    fi
    echo "Health check attempt $((elapsed / HEALTH_CHECK_INTERVAL + 1))/${max_attempts}"
    sleep "$HEALTH_CHECK_INTERVAL"
    elapsed=$((elapsed + HEALTH_CHECK_INTERVAL))
  done

  echo "Service failed health check"
  local body code
  body=$(mktemp)
  code=$(curl -s -m 15 -o "${body}" -w "%{http_code}" "${health_url}") || true
  echo "HTTP status: ${code:-000}"
  head -c 800 "${body}" 2>/dev/null || true
  echo
  rm -f "${body}"
  echo "Containers were deployed; verify: podman logs ${APP_CONTAINER_NAME}"
  return 1
}

echo "==> Repo:       $REPO_ROOT"
echo "==> APP_DIR:    $APP_DIR"
echo "==> TARGET:     $TARGET (NODE_ENV=$API_NODE_ENV)"
echo "==> APP_PORT:   $APP_PORT"
echo "==> Image tag:  $GITHUB_SHA"
echo "==> API image:  $APP_IMAGE"

if [[ "$PULL_FROM_GHCR" == 1 ]]; then
  echo "==> PULL_FROM_GHCR=1: pulling from GHCR"
  setup_directories
elif [[ "$SKIP_BUILD" -eq 0 ]]; then
  if [[ "$SKIP_ENFORCE" -eq 0 ]]; then
    enforce_minimum_package_age
  else
    echo "==> Skipping package-age enforcement (--skip-enforce)"
  fi
  if [[ "$SKIP_CI" -eq 0 ]]; then
    ci_validate
  else
    echo "==> Skipping CI validation (--skip-ci)"
  fi
  build_images
  setup_directories
else
  echo "==> Skipping build (--skip-build)"
  setup_directories
fi

deploy_containers

if health_check; then
  echo "==> Local deploy finished successfully"
  echo "    curl -s \"http://127.0.0.1:${APP_PORT}/health\""
  exit 0
fi

echo "Verify manually: curl -s \"http://127.0.0.1:${APP_PORT}/health\"" >&2
exit 1
