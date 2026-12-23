import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { configureLogger, logger } from "./logging/logger.js";

type DeploymentTier = "development" | "main";
type GitBackendKind = "local" | "github" | "gitlab";

type ConfigSource =
  | "environment"
  | "tier file"
  | "sdk default"
  | "call default";

type ResolvedEntry = {
  value: unknown;
  source: ConfigSource;
  reason?: string;
};

export type AtelierConfig = {
  tier: DeploymentTier;
  serviceName: string;
  dataRoot: string;
  bareDir: string;
  workTree: string;
  idempotencyDir: string;
  port: number;
  /**
   * Absolute public API base override (`ATELIER_PUBLIC_API_BASE`).
   * When set, skill Canonical / apiEndpoint pin to this URL.
   */
  publicApiBase?: string;
  /**
   * Public listen/proxy port for Canonical when Rodit peer URL omits :port
   * (`ATELIER_PUBLIC_PORT`, e.g. 8787).
   */
  publicPort?: number;
  logLevel: string;
  lokiUrl?: string;
  lokiBasicAuth?: string;
  lokiTlsSkipVerify: boolean;
  /** When true, mutating routes require a non-empty base_sha. */
  requireBaseSha: boolean;
  /** Comma-separated actors allowed to POST /v1/ops/repair. Empty → admin if allowlisted. */
  repairActors: string;
  /** Boot-time full-depth feed health walk (default true; slow-boot opt-out). */
  bootDeepHealth: boolean;
  gitBackend: GitBackendKind;
  users: string;
  /** name=tokenId pairs mapping readable actors to Passport token ids */
  userRodits: string;
  apiKeys: string;
  apiKeysFile?: string;
  github: {
    token?: string;
    repo?: string;
    remoteUrl?: string;
  };
  gitlab: {
    token?: string;
    project?: string;
    host: string;
    remoteUrl?: string;
  };
  passport: {
    enabled: boolean;
    jwksUrl?: string;
    audience?: string;
    issuer?: string;
    actorClaim: string;
    dev: boolean;
    trustUnverified: boolean;
  };
  /** Federated peer login via @rodit/rodit-auth-be (lastcradle-style). */
  roditAuthEnabled: boolean;
  near: {
    rpcUrl?: string;
    contractId?: string;
    credentialsJsonB64?: string;
    credentialsFilePath?: string;
    /** Outbound NEAR RPC deadline (ms). */
    rpcTimeoutMs: number;
    /** Live NEAR fact cache TTL (ms); SDK env `NEAR_RPC_CACHE_TTL`. */
    rpcCacheTtlMs: number;
    /** Session validation cache TTL (ms); SDK env `SESSION_VALIDATION_CACHE_TTL`. */
    sessionValidationCacheTtlMs: number;
    /** Required when roditAuthEnabled; billable RPC call ceilings. */
    budgetMonthly?: number;
    budgetUserDay?: number;
    budgetUserSession?: number;
  };
  feed: {
    /** Push tail interval; 0 disables the tail (feed stays pull-only). */
    pushIntervalMs: number;
    pushTimeoutMs: number;
  };
  mcp: {
    actor?: string;
    apiKey?: string;
  };
};

type RawBag = Record<string, unknown>;

const SENSITIVE_RE =
  /password|secret|token|private|basic_auth|credential|api_key|privkey|authorization|api_keys/i;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

/**
 * Tier JSON (+ Rodit SDK via NODE_CONFIG_DIR) lives under the deployment app
 * tree (~/atelier-app/config), not in the gate image. The image ships only the
 * env-var map; deploy bind-mounts the host config directory to /app/config.
 */
export function resolveConfigDir(
  env: NodeJS.ProcessEnv = process.env,
  tier?: DeploymentTier,
): string {
  const fromEnv = env.ATELIER_CONFIG_DIR?.trim();
  if (fromEnv) return path.resolve(fromEnv);

  const activeTier = tier ?? readTier(env);
  const sibling = path.resolve(repoRoot, "../atelier-app/config");
  if (fs.existsSync(path.join(sibling, `${activeTier}.json`))) {
    return sibling;
  }

  return path.join(repoRoot, "config");
}

/** Bootstrap only: read NODE_ENV to select the tier file. Not an app setting path. */
function readTier(env: NodeJS.ProcessEnv): DeploymentTier {
  const raw = (env.NODE_ENV || "development").toLowerCase();
  if (raw === "main") return "main";
  if (raw === "development") return "development";
  // Reject legacy production/prod as tier names (vocabulary standard).
  if (raw === "production" || raw === "prod") {
    throw new Error(
      `NODE_ENV=${raw} is not a deployment tier; use development or main`,
    );
  }
  throw new Error(`NODE_ENV must be development|main, got ${raw}`);
}

/** Boolean config is the string "true" or "false" only (configuration-standard). */
function truthy(v: unknown, fallback: boolean): boolean {
  if (v === undefined || v === null || v === "") return fallback;
  if (typeof v === "boolean") {
    throw new Error(
      'boolean configuration must be the string "true" or "false", not a JSON boolean',
    );
  }
  const s = String(v).toLowerCase();
  if (s === "true") return true;
  if (s === "false") return false;
  return fallback;
}

function asString(v: unknown, fallback = ""): string {
  if (v === undefined || v === null) return fallback;
  return String(v);
}

function optionalPositiveInt(v: unknown): number | undefined {
  if (v === undefined || v === null || v === "") return undefined;
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return undefined;
  return Math.floor(n);
}

function loadJson(filePath: string): RawBag {
  if (!fs.existsSync(filePath)) return {};
  return JSON.parse(fs.readFileSync(filePath, "utf8")) as RawBag;
}

/**
 * Priority: environment (via custom-environment-variables map) → tier file → call default.
 * Call sites must use get()/loadConfig(), not process.env.
 */
class ConfigReader {
  readonly tier: DeploymentTier;
  private tierFile: RawBag;
  private envMap: Record<string, string>;
  private resolved = new Map<string, ResolvedEntry>();
  private env: NodeJS.ProcessEnv;

  constructor(env: NodeJS.ProcessEnv = process.env, tier?: DeploymentTier) {
    this.env = env;
    this.tier = tier ?? readTier(env);
    const configDir = resolveConfigDir(env, this.tier);
    if (!env.NODE_CONFIG_DIR) {
      process.env.NODE_CONFIG_DIR = configDir;
    }
    try {
      fs.accessSync(configDir, fs.constants.R_OK);
    } catch {
      throw new Error(
        `config directory not readable (${configDir}): API runs as uid 1000 — chmod 755 the mount (see docs/deploy-howto.md)`,
      );
    }
    this.tierFile = loadJson(path.join(configDir, `${this.tier}.json`));
    this.envMap = loadJson(
      path.join(configDir, "custom-environment-variables.json"),
    ) as Record<string, string>;
  }

  get(key: string, defaultValue?: unknown): unknown {
    const envName = this.envMap[key] ?? key;
    if (Object.prototype.hasOwnProperty.call(this.env, envName)) {
      const value = this.env[envName];
      this.resolved.set(key, { value, source: "environment" });
      return value;
    }
    if (Object.prototype.hasOwnProperty.call(this.tierFile, key)) {
      const value = this.tierFile[key];
      this.resolved.set(key, { value, source: "tier file" });
      return value;
    }
    if (defaultValue !== undefined) {
      this.resolved.set(key, {
        value: defaultValue,
        source: "call default",
      });
      return defaultValue;
    }
    this.resolved.set(key, { value: undefined, source: "call default" });
    return undefined;
  }

  snapshotEntries(): Record<string, ResolvedEntry> {
    const out: Record<string, ResolvedEntry> = {};
    for (const [k, v] of this.resolved) {
      out[k] = {
        value: redactValue(k, v.value),
        source: v.source,
        ...(v.reason ? { reason: v.reason } : {}),
      };
    }
    return Object.fromEntries(
      Object.entries(out).sort(([a], [b]) => a.localeCompare(b)),
    );
  }
}

function redactValue(key: string, value: unknown): unknown {
  if (value === undefined || value === null || value === "") return "ABSENT";
  if (SENSITIVE_RE.test(key)) return "PRESENT-REDACTED";
  return value;
}

let singleton: { reader: ConfigReader; config: AtelierConfig } | undefined;

export function loadConfig(
  env: NodeJS.ProcessEnv = process.env,
): AtelierConfig {
  const reader = new ConfigReader(env);
  const dataRoot = asString(
    reader.get("ATELIER_DATA_DIR", path.resolve("data")),
  );
  const backend = asString(
    reader.get("ATELIER_GIT_BACKEND", "local"),
  ).toLowerCase() as GitBackendKind;
  if (!["local", "github", "gitlab"].includes(backend)) {
    throw new Error(
      `ATELIER_GIT_BACKEND must be local|github|gitlab, got ${backend}`,
    );
  }

  const requireDefault = reader.tier === "main";
  const config: AtelierConfig = {
    tier: reader.tier,
    serviceName: asString(reader.get("SERVICE_NAME", "atelier")),
    dataRoot,
    bareDir: asString(
      reader.get("ATELIER_GIT_BARE", path.join(dataRoot, "canonical.git")),
    ),
    workTree: asString(
      reader.get("ATELIER_GIT_WORKTREE", path.join(dataRoot, "worktree")),
    ),
    idempotencyDir: path.join(dataRoot, "idempotency"),
    port: Number(reader.get("ATELIER_PORT", 8080)),
    publicApiBase:
      asString(reader.get("ATELIER_PUBLIC_API_BASE", "")) || undefined,
    publicPort: optionalPositiveInt(
      reader.get("ATELIER_PUBLIC_PORT", undefined),
    ),
    logLevel: asString(reader.get("LOG_LEVEL", "info")),
    lokiUrl: asString(reader.get("LOKI_URL", "")) || undefined,
    lokiBasicAuth: asString(reader.get("LOKI_BASIC_AUTH", "")) || undefined,
    lokiTlsSkipVerify: truthy(
      reader.get("LOKI_TLS_SKIP_VERIFY", "false"),
      false,
    ),
    requireBaseSha: truthy(
      reader.get("ATELIER_REQUIRE_BASE_SHA", requireDefault ? "true" : "false"),
      requireDefault,
    ),
    repairActors: asString(reader.get("ATELIER_REPAIR_ACTORS", "")),
    bootDeepHealth: truthy(
      reader.get("ATELIER_BOOT_DEEP_HEALTH", "true"),
      true,
    ),
    gitBackend: backend,
    users: asString(reader.get("ATELIER_USERS", "")),
    userRodits: asString(reader.get("ATELIER_USER_RODITS", "")),
    apiKeys: asString(reader.get("ATELIER_API_KEYS", "")),
    apiKeysFile: asString(reader.get("ATELIER_API_KEYS_FILE", "")) || undefined,
    github: {
      token: asString(reader.get("ATELIER_GITHUB_TOKEN", "")) || undefined,
      repo: asString(reader.get("ATELIER_GITHUB_REPO", "")) || undefined,
      remoteUrl: asString(reader.get("ATELIER_GITHUB_REMOTE", "")) || undefined,
    },
    gitlab: {
      token: asString(reader.get("ATELIER_GITLAB_TOKEN", "")) || undefined,
      project: asString(reader.get("ATELIER_GITLAB_PROJECT", "")) || undefined,
      host: asString(reader.get("ATELIER_GITLAB_HOST", "https://gitlab.com")),
      remoteUrl: asString(reader.get("ATELIER_GITLAB_REMOTE", "")) || undefined,
    },
    passport: {
      enabled: truthy(reader.get("ATELIER_PASSPORT_ENABLED", "false"), false),
      jwksUrl:
        asString(reader.get("ATELIER_PASSPORT_JWKS_URL", "")) || undefined,
      audience:
        asString(reader.get("ATELIER_PASSPORT_AUDIENCE", "")) || undefined,
      issuer: asString(reader.get("ATELIER_PASSPORT_ISSUER", "")) || undefined,
      actorClaim: asString(
        reader.get("ATELIER_PASSPORT_ACTOR_CLAIM", "actor_id"),
      ),
      dev: truthy(reader.get("ATELIER_PASSPORT_DEV", "false"), false),
      trustUnverified: truthy(
        reader.get("ATELIER_PASSPORT_TRUST_UNVERIFIED", "false"),
        false,
      ),
    },
    roditAuthEnabled: truthy(
      reader.get("ATELIER_RODIT_AUTH_ENABLED", "false"),
      false,
    ),
    near: {
      rpcUrl: asString(reader.get("NEAR_RPC_URL", "")) || undefined,
      contractId: asString(reader.get("NEAR_CONTRACT_ID", "")) || undefined,
      credentialsJsonB64:
        asString(reader.get("NEAR_CREDENTIALS_JSON_B64", "")) || undefined,
      credentialsFilePath:
        asString(reader.get("NEAR_CREDENTIALS_FILE_PATH", "")) || undefined,
      rpcTimeoutMs: Math.max(
        500,
        Number(reader.get("NEAR_RPC_TIMEOUT_MS", 10_000)),
      ),
      rpcCacheTtlMs: Math.max(
        1,
        Number(reader.get("NEAR_RPC_CACHE_TTL", 30_000)),
      ),
      sessionValidationCacheTtlMs: Math.max(
        1,
        Number(reader.get("SESSION_VALIDATION_CACHE_TTL", 60_000)),
      ),
      budgetMonthly: optionalPositiveInt(
        reader.get("NEAR_RPC_BUDGET_MONTHLY", undefined),
      ),
      budgetUserDay: optionalPositiveInt(
        reader.get("NEAR_RPC_BUDGET_USER_DAY", undefined),
      ),
      budgetUserSession: optionalPositiveInt(
        reader.get("NEAR_RPC_BUDGET_USER_SESSION", undefined),
      ),
    },
    feed: {
      pushIntervalMs: Math.max(
        0,
        Number(reader.get("ATELIER_FEED_PUSH_INTERVAL_MS", 15_000)),
      ),
      pushTimeoutMs: Math.max(
        500,
        Number(reader.get("ATELIER_FEED_PUSH_TIMEOUT_MS", 5_000)),
      ),
    },
    mcp: {
      actor: asString(reader.get("ATELIER_MCP_ACTOR", "")) || undefined,
      apiKey: asString(reader.get("ATELIER_MCP_API_KEY", "")) || undefined,
    },
  };

  validateConfig(config);
  configureLogger({
    logLevel: config.logLevel,
    serviceName: config.serviceName,
    lokiUrl: config.lokiUrl,
    lokiBasicAuth: config.lokiBasicAuth,
    lokiTlsSkipVerify: config.lokiTlsSkipVerify,
  });
  singleton = { reader, config };
  return config;
}

function getConfig(): AtelierConfig {
  if (!singleton) return loadConfig();
  return singleton.config;
}

function getConfigReader(): ConfigReader {
  if (!singleton) loadConfig();
  if (!singleton) throw new Error("configuration not loaded");
  return singleton.reader;
}

export function validateConfig(cfg: AtelierConfig): void {
  if (!Number.isFinite(cfg.port) || cfg.port <= 0) {
    throw new Error("ATELIER_PORT must be a positive number");
  }
  if (!Number.isFinite(cfg.near.rpcCacheTtlMs) || cfg.near.rpcCacheTtlMs <= 0) {
    throw new Error("NEAR_RPC_CACHE_TTL must be a positive number");
  }
  if (
    !Number.isFinite(cfg.near.sessionValidationCacheTtlMs) ||
    cfg.near.sessionValidationCacheTtlMs <= 0
  ) {
    throw new Error("SESSION_VALIDATION_CACHE_TTL must be a positive number");
  }
  if (!["error", "warn", "info", "debug"].includes(cfg.logLevel)) {
    throw new Error("LOG_LEVEL must be error|warn|info|debug");
  }
  if (cfg.tier === "main" && !cfg.requireBaseSha) {
    throw new Error("main tier requires ATELIER_REQUIRE_BASE_SHA=true");
  }
  if (
    cfg.gitBackend === "github" &&
    !cfg.github.repo &&
    !cfg.github.remoteUrl
  ) {
    throw new Error(
      "ATELIER_GIT_BACKEND=github requires ATELIER_GITHUB_REPO or ATELIER_GITHUB_REMOTE",
    );
  }
  if (
    cfg.gitBackend === "gitlab" &&
    !cfg.gitlab.project &&
    !cfg.gitlab.remoteUrl
  ) {
    throw new Error(
      "ATELIER_GIT_BACKEND=gitlab requires ATELIER_GITLAB_PROJECT or ATELIER_GITLAB_REMOTE",
    );
  }
  if (cfg.roditAuthEnabled) {
    if (!cfg.near.rpcUrl) {
      throw new Error("ATELIER_RODIT_AUTH_ENABLED=true requires NEAR_RPC_URL");
    }
    if (
      !cfg.near.budgetMonthly ||
      !cfg.near.budgetUserDay ||
      !cfg.near.budgetUserSession
    ) {
      throw new Error(
        "ATELIER_RODIT_AUTH_ENABLED=true requires NEAR_RPC_BUDGET_MONTHLY, NEAR_RPC_BUDGET_USER_DAY, and NEAR_RPC_BUDGET_USER_SESSION (positive integers)",
      );
    }
  }
}

export function logResolvedStartupSnapshot(): void {
  const reader = getConfigReader();
  const entries = reader.snapshotEntries();
  logger.info("Resolved configuration at startup", {
    component: "config",
    operation: "startup.snapshot",
    result: "success",
    configKeyCount: Object.keys(entries).length,
    config: entries,
  });
}
