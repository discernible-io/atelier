#!/usr/bin/env bash
# Local Podman deploy for atelier — mirrors .github/workflows/deploy.yml on this host.
# GitHub Actions builds/pushes GHCR images; locally we build the same image refs
# without pushing, or pull them with PULL_FROM_GHCR=1.
#
# Topology: nginx TLS on APP_PORT (8787) → API container ATELIER_PORT (8080) in-pod.
#
# Usage (repo root):
#   ./scripts/deploy-local-podman.sh
#   TARGET=main ./scripts/deploy-local-podman.sh
#   ./scripts/deploy-local-podman.sh --skip-build
#   ./scripts/deploy-local-podman.sh --skip-ci
#   ./scripts/deploy-local-podman.sh --skip-enforce
#
# Env (defaults mirror deploy.yml env: block):
#   APP_DIR                  App data root (default: <repo>/../atelier-app)
#   APP_PORT                 Public nginx TLS port (default: 8787)
#   API_PORT                 Pod-local API port (default: 8080)
#   DOMAIN                   TLS server_name / health Host (default: domain-not-set.example.com; set in $APP_DIR/deploy.env)
#   POD_NAME                 Pod name (default: atelier-pod)
#   APP_CONTAINER_NAME       API container (default: atelier-container)
#   NGINX_CONTAINER_NAME     Nginx container (default: atelier-nginx)
#   TARGET                   development or main (default: current git branch)
#   GITHUB_SHA / LOCAL_TAG   Image tag (default: full git SHA, matching github.sha)
#   GITHUB_REPOSITORY        owner/repo for GHCR image name (default: from git remote origin)
#   GITHUB_ACTOR             GHCR username for PULL_FROM_GHCR=1 (default: current user)
#   GHCR_PULL_TOKEN          GHCR token for PULL_FROM_GHCR=1
#   HEALTH_CHECK_TIMEOUT     Seconds (default: 120)
#   HEALTH_CHECK_INTERVAL    Seconds (default: 5)
#   NEAR_RPC_CACHE_TTL       Override; else deploy.yml env (must be in config/custom-environment-variables.json)
#   SESSION_VALIDATION_CACHE_TTL  Override; else deploy.yml env (must be in the env map)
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
      sed -n '1,40p' "$0"
      exit 0
      ;;
  esac
done

REPO_ROOT="${REPO_ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
APP_DIR="${APP_DIR:-${REPO_ROOT}/../atelier-app}"
APP_DIR="${APP_DIR/#\~/$HOME}"

# Host-only knobs (DOMAIN, …). Not the API --env-file.
if [[ -f "${APP_DIR}/deploy.env" ]]; then
  # shellcheck disable=SC1091
  set -a
  # shellcheck source=/dev/null
  source "${APP_DIR}/deploy.env"
  set +a
fi

APP_PORT="${APP_PORT:-8787}"
API_PORT="${API_PORT:-8080}"
DOMAIN="${DOMAIN:-domain-not-set.example.com}"
POD_NAME="${POD_NAME:-atelier-pod}"
APP_CONTAINER_NAME="${APP_CONTAINER_NAME:-atelier-container}"
NGINX_CONTAINER_NAME="${NGINX_CONTAINER_NAME:-atelier-nginx}"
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

# Cache TTLs: operator env wins; otherwise take deploy.yml env values whose
# names are mapped in config/custom-environment-variables.json.
deploy_yml_env() {
  local key="$1"
  local file="${REPO_ROOT}/.github/workflows/deploy.yml"
  local val
  val="$(awk -v k="$key" '
    $0 ~ "^  " k ": " {
      v=$2
      gsub(/"/, "", v)
      print v
      exit
    }
  ' "$file")"
  if [[ -z "$val" ]]; then
    echo "Missing ${key} in ${file} env:" >&2
    exit 1
  fi
  printf '%s' "$val"
}

require_mapped_env() {
  local key="$1"
  local map="${REPO_ROOT}/config/custom-environment-variables.json"
  if ! grep -Eq "\"${key}\"[[:space:]]*:[[:space:]]*\"${key}\"" "$map"; then
    echo "Missing ${key} mapping in ${map}" >&2
    exit 1
  fi
}

require_mapped_env NEAR_RPC_CACHE_TTL
require_mapped_env SESSION_VALIDATION_CACHE_TTL
NEAR_RPC_CACHE_TTL="${NEAR_RPC_CACHE_TTL:-$(deploy_yml_env NEAR_RPC_CACHE_TTL)}"
SESSION_VALIDATION_CACHE_TTL="${SESSION_VALIDATION_CACHE_TTL:-$(deploy_yml_env SESSION_VALIDATION_CACHE_TTL)}"

GITHUB_REPOSITORY="${GITHUB_REPOSITORY:-$(github_repository_from_origin || echo local/atelier)}"
APP_IMAGE_NAME="${APP_IMAGE_NAME:-${GITHUB_REPOSITORY}}"
NGINX_IMAGE_NAME="${NGINX_IMAGE_NAME:-${GITHUB_REPOSITORY}/atelier-nginx}"
APP_IMAGE="${REGISTRY}/${APP_IMAGE_NAME}:${GITHUB_SHA}"
APP_IMAGE_LATEST="${REGISTRY}/${APP_IMAGE_NAME}:latest"
APP_IMAGE_LOCAL="localhost/atelier:${GITHUB_SHA}"
NGINX_IMAGE="${REGISTRY}/${NGINX_IMAGE_NAME}:${GITHUB_SHA}"
NGINX_IMAGE_LATEST="${REGISTRY}/${NGINX_IMAGE_NAME}:latest"
NGINX_IMAGE_LOCAL="localhost/atelier-nginx:${GITHUB_SHA}"

SECRETS_FILE="${APP_DIR}/secrets/secrets.env"

cd "$REPO_ROOT"

ensure_secrets() {
  if [[ ! -f "$SECRETS_FILE" ]]; then
    echo "Missing secrets file: $SECRETS_FILE" >&2
    echo "Create it (mode 0600) with runtime env (ATELIER_USERS, ATELIER_API_KEYS, …)." >&2
    echo "See docs/deploy-howto.md." >&2
    exit 1
  fi
  chmod 600 "$SECRETS_FILE" || true
}

ensure_certs() {
  if [[ ! -f "${APP_DIR}/certs/fullchain.pem" || ! -f "${APP_DIR}/certs/privkey.pem" ]]; then
    echo "Missing TLS PEMs under ${APP_DIR}/certs/ (fullchain.pem, privkey.pem)." >&2
    echo "Issue/install via ~/infra: sudo ./generate-cert-letsencrypt.sh ${DOMAIN} && sudo ./install-certs-to-apps.sh" >&2
    exit 1
  fi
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
  echo "==> build-images (local podman build; deploy.yml uses Dockerfile + nginx.Dockerfile)"
  podman build \
    -f ./Dockerfile \
    -t "$APP_IMAGE" \
    -t "$APP_IMAGE_LOCAL" \
    "$REPO_ROOT"
  podman build \
    -f ./nginx.Dockerfile \
    --build-arg "NODE_ENV=${API_NODE_ENV}" \
    -t "$NGINX_IMAGE" \
    -t "$NGINX_IMAGE_LOCAL" \
    "$REPO_ROOT"
  if [[ "$TARGET" == "main" ]]; then
    podman tag "$APP_IMAGE" "$APP_IMAGE_LATEST"
    podman tag "$NGINX_IMAGE" "$NGINX_IMAGE_LATEST"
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
  mkdir -p "${APP_DIR}"/{certs,config,logs,data,nginx,secrets} || true
  podman unshare mkdir -p "${APP_DIR}/logs/nginx" || mkdir -p "${APP_DIR}/logs/nginx" || true
  chmod 750 "${APP_DIR}/secrets" || true
  chmod 0711 "${APP_DIR}/certs" || true
  ensure_secrets
  ensure_certs
  if [[ ! -f "${APP_DIR}/config/${API_NODE_ENV}.json" ]]; then
    echo "Missing ${APP_DIR}/config/${API_NODE_ENV}.json — run ./scripts/init-atelier-app.sh" >&2
    exit 1
  fi
  # API container runs as uid 1000; tier JSON is non-secret (secrets stay in secrets.env).
  chmod 755 "${APP_DIR}/config" 2>/dev/null || true
  chmod 644 "${APP_DIR}/config"/*.json 2>/dev/null || true

  if [[ "$PULL_FROM_GHCR" == 1 ]]; then
    if [[ -n "${GHCR_PULL_TOKEN:-}" ]]; then
      printf '%s\n' "$GHCR_PULL_TOKEN" | podman login "$REGISTRY" -u "$GITHUB_ACTOR" --password-stdin
    elif ! podman login "$REGISTRY" --get-login >/dev/null 2>&1; then
      echo "PULL_FROM_GHCR=1 requires GHCR_PULL_TOKEN or: podman login ${REGISTRY}" >&2
      exit 1
    fi
  fi
}

resolve_image() {
  local preferred="$1" local_fallback="$2"
  if [[ "$PULL_FROM_GHCR" == 1 ]]; then
    podman pull "$preferred"
    printf '%s' "$preferred"
    return
  fi
  if podman image exists "$preferred"; then
    printf '%s' "$preferred"
    return
  fi
  if podman image exists "$local_fallback"; then
    printf '%s' "$local_fallback"
    return
  fi
  echo "Missing image: $preferred (and $local_fallback)" >&2
  exit 1
}

# Mirrors workflow step: Deploy containers (API + nginx TLS sidecar)
deploy_containers() {
  echo "==> Deploy containers (deploy.yml)"
  set -euo pipefail

  local api_image nginx_image
  api_image="$(resolve_image "$APP_IMAGE" "$APP_IMAGE_LOCAL")"
  nginx_image="$(resolve_image "$NGINX_IMAGE" "$NGINX_IMAGE_LOCAL")"

  cd "$APP_DIR"

  podman pod exists "$POD_NAME" && podman pod rm -f "$POD_NAME" || true

  podman pod create --name "$POD_NAME" -p "${APP_PORT}:${APP_PORT}"

  mkdir -p "${APP_DIR}/logs" "${APP_DIR}/data" || true
  # logs/ may already be owned by userns from a prior deploy — create via unshare.
  podman unshare mkdir -p "${APP_DIR}/logs/nginx" || mkdir -p "${APP_DIR}/logs/nginx"
  # Runtime API image runs as nodeuser uid/gid 1000.
  podman unshare chown -R 1000:1000 "${APP_DIR}/data" "${APP_DIR}/logs" || true
  podman unshare chmod g+w "${APP_DIR}/data" || true

  # Nginx (uid 101) owns certs + nginx log dir (after recursive API chown above).
  podman unshare chmod 0775 "${APP_DIR}/logs/nginx" || true
  podman unshare chown -R 101:101 "${APP_DIR}/logs/nginx" || true
  podman unshare chown 101:101 "${APP_DIR}/certs/privkey.pem" "${APP_DIR}/certs/fullchain.pem" || true
  podman unshare chmod 600 "${APP_DIR}/certs/privkey.pem" || true
  podman unshare chmod 644 "${APP_DIR}/certs/fullchain.pem" || true

  podman run -d \
    --log-driver=k8s-file \
    --pod "$POD_NAME" \
    --name "$APP_CONTAINER_NAME" \
    --restart=unless-stopped \
    --env-file "$SECRETS_FILE" \
    -e "NODE_ENV=${API_NODE_ENV}" \
    -e "ATELIER_DATA_DIR=/data" \
    -e "ATELIER_PORT=${API_PORT}" \
    -e "ATELIER_CONFIG_DIR=/app/config" \
    -e "NODE_CONFIG_DIR=/app/config" \
    -e "NEAR_RPC_CACHE_TTL=${NEAR_RPC_CACHE_TTL}" \
    -e "SESSION_VALIDATION_CACHE_TTL=${SESSION_VALIDATION_CACHE_TTL}" \
    -v "${APP_DIR}/data:/data:Z" \
    -v "${APP_DIR}/logs:/app/logs:Z" \
    -v "${APP_DIR}/config:/app/config:Z,ro" \
    "$api_image"

  podman run -d \
    --log-driver=k8s-file \
    --pod "$POD_NAME" \
    --name "$NGINX_CONTAINER_NAME" \
    --restart=unless-stopped \
    -v "${APP_DIR}/certs:/app/certs:Z,ro" \
    -v "${APP_DIR}/logs/nginx:/var/log/nginx:Z,U" \
    "$nginx_image"

  podman container exists "$APP_CONTAINER_NAME"
  podman container exists "$NGINX_CONTAINER_NAME"
  podman inspect "$APP_CONTAINER_NAME" --format '{{.State.Status}}' | grep -E 'running|created'
  podman inspect "$NGINX_CONTAINER_NAME" --format '{{.State.Status}}' | grep -E 'running|created'
  podman ps -a
  podman logs "$APP_CONTAINER_NAME" || true
  podman logs "$NGINX_CONTAINER_NAME" || true
}

# Mirrors workflow step: Health check (HTTPS via nginx)
health_check() {
  echo "==> Health check (deploy.yml)"
  local health_url="https://${DOMAIN}:${APP_PORT}/health"
  echo "Probing: ${health_url} (resolve → 127.0.0.1)"

  local elapsed=0
  local max_attempts=$((HEALTH_CHECK_TIMEOUT / HEALTH_CHECK_INTERVAL))
  while [[ $elapsed -lt $HEALTH_CHECK_TIMEOUT ]]; do
    if curl -fsSk -m 5 --resolve "${DOMAIN}:${APP_PORT}:127.0.0.1" "${health_url}" 2>/dev/null | grep -q '"status"'; then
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
  code=$(curl -sSk -m 15 --resolve "${DOMAIN}:${APP_PORT}:127.0.0.1" -o "${body}" -w "%{http_code}" "${health_url}") || true
  echo "HTTP status: ${code:-000}"
  head -c 800 "${body}" 2>/dev/null || true
  echo
  rm -f "${body}"
  echo "Containers were deployed; verify: podman logs ${APP_CONTAINER_NAME} / ${NGINX_CONTAINER_NAME}"
  return 1
}

echo "==> Repo:       $REPO_ROOT"
echo "==> APP_DIR:    $APP_DIR"
echo "==> TARGET:     $TARGET (NODE_ENV=$API_NODE_ENV)"
echo "==> DOMAIN:     $DOMAIN"
echo "==> APP_PORT:   $APP_PORT (nginx TLS)"
echo "==> API_PORT:   $API_PORT (pod-local)"
echo "==> Image tag:  $GITHUB_SHA"
echo "==> API image:  $APP_IMAGE"
echo "==> Nginx image:$NGINX_IMAGE"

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
  echo "    curl -fsSk --resolve \"${DOMAIN}:${APP_PORT}:127.0.0.1\" \"https://${DOMAIN}:${APP_PORT}/health\""
  exit 0
fi

echo "Verify manually: curl -fsSk --resolve \"${DOMAIN}:${APP_PORT}:127.0.0.1\" \"https://${DOMAIN}:${APP_PORT}/health\"" >&2
exit 1
