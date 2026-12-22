import fs from "node:fs";
import path from "node:path";
import type { AtelierConfig } from "../config.js";
import { normalizePeerApiBase } from "../http/skill-content.js";
import { logger } from "../logging/logger.js";
import {
  type RoditClientLike,
  type RoditSdk,
  loadRoditSdk,
} from "./rodit-cjs.js";
import { FileSessionStore } from "./session-file-store.js";

export type RoditRuntime = {
  sdk: RoditSdk;
  client: RoditClientLike;
  /**
   * Service RODiT peer URL (`own_rodit.metadata.subjectuniqueidentifier_url`).
   * Authoritative `apiEndpoint` / skill Canonical for this gate when Rodit is on.
   */
  peerApiBase: string | null;
};

const PLACEHOLDER_PEER_RE =
  /^(https?:\/\/)?(api-url-not-set\.example\.com|domain-not-set\.example\.com)(:\d+)?\/?$/i;

/** Pull peer URL from rodit-auth-be `getConfigOwnRodit()` shape. */
export function peerApiBaseFromOwnRoditConfig(config: unknown): string | null {
  if (!config || typeof config !== "object") return null;
  const root = config as Record<string, unknown>;
  const own = root.own_rodit;
  const meta =
    own && typeof own === "object"
      ? ((own as Record<string, unknown>).metadata as
          | Record<string, unknown>
          | undefined)
      : undefined;
  const raw =
    (typeof meta?.subjectuniqueidentifier_url === "string"
      ? meta.subjectuniqueidentifier_url
      : undefined) ||
    (typeof root.apiendpoint === "string" ? root.apiendpoint : undefined) ||
    (typeof root.apiEndpoint === "string" ? root.apiEndpoint : undefined);
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim().replace(/\/$/, "");
  if (!trimmed || PLACEHOLDER_PEER_RE.test(trimmed)) return null;
  // On-chain metadata sometimes omits the scheme; agents need an absolute URL.
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return `https://${trimmed}`;
}

/**
 * Optional Rodit federated-auth bootstrap.
 * Returns null when disabled or credentials are missing (API-key-only mode).
 */
export async function initRoditAuth(
  cfg: AtelierConfig,
): Promise<RoditRuntime | null> {
  if (!cfg.roditAuthEnabled) {
    logger.info("Rodit federated auth disabled", {
      component: "auth",
      operation: "rodit.init",
      result: "success",
      resultText: "ATELIER_RODIT_AUTH_ENABLED=false; API-key-only",
    });
    return null;
  }

  const credsB64 = cfg.near.credentialsJsonB64?.trim();
  const credFile = cfg.near.credentialsFilePath?.trim();
  const hasFileCreds = Boolean(credFile && fs.existsSync(credFile));
  if (!credsB64 && !hasFileCreds) {
    logger.warn("Rodit auth enabled but NEAR credentials missing", {
      component: "auth",
      operation: "rodit.init",
      sourceId: "auth/rodit",
      result: "failure",
      resultText:
        "set NEAR_CREDENTIALS_JSON_B64 or NEAR_CREDENTIALS_FILE_PATH; continuing API-key-only",
    });
    return null;
  }

  // Bridge decoded config into process.env once for @rodit/rodit-auth-be (SDK reader).
  if (credsB64) process.env.NEAR_CREDENTIALS_JSON_B64 = credsB64;
  if (credFile) process.env.NEAR_CREDENTIALS_FILE_PATH = credFile;
  if (cfg.near.rpcUrl) process.env.NEAR_RPC_URL = cfg.near.rpcUrl;
  if (cfg.near.contractId) process.env.NEAR_CONTRACT_ID = cfg.near.contractId;
  if (!process.env.NEAR_RPC_CACHE_TTL) {
    process.env.NEAR_RPC_CACHE_TTL = String(cfg.near.rpcCacheTtlMs);
  }
  if (!process.env.SESSION_VALIDATION_CACHE_TTL) {
    process.env.SESSION_VALIDATION_CACHE_TTL = String(
      cfg.near.sessionValidationCacheTtlMs,
    );
  }

  // Keep a path under data root for SDK config compatibility (not a workshop DB).
  const sessionDir = path.join(cfg.dataRoot, "rodit-sessions");
  fs.mkdirSync(sessionDir, { recursive: true });
  process.env.API_DEFAULT_OPTIONS_DB_PATH = path.join(
    cfg.dataRoot,
    "sessions.placeholder",
  );

  const sdk = loadRoditSdk();

  try {
    const store = new FileSessionStore({ dir: sessionDir });
    sdk.setExpressSessionStore(store);
    logger.info("Rodit file session store configured", {
      component: "auth",
      operation: "rodit.sessionStore",
      result: "success",
      sessionDir,
    });
  } catch (e) {
    logger.warn("Rodit session store setup failed; SDK may use memory", {
      component: "auth",
      operation: "rodit.sessionStore",
      sourceId: "auth/rodit",
      result: "failure",
      resultText: e instanceof Error ? e.message : String(e),
    });
  }

  try {
    sdk.validateConfig(sdk.logger);
  } catch (e) {
    logger.warn("Rodit validateConfig failed", {
      component: "auth",
      operation: "rodit.validateConfig",
      sourceId: "auth/rodit",
      result: "failure",
      resultText: e instanceof Error ? e.message : String(e),
    });
    return null;
  }

  try {
    const client = await sdk.RoditClient.create("server");
    let peerApiBase: string | null = null;
    try {
      const ownCfg = await client.getConfigOwnRodit();
      peerApiBase = peerApiBaseFromOwnRoditConfig(ownCfg);
    } catch (e) {
      logger.warn("Rodit peer URL read failed", {
        component: "auth",
        operation: "rodit.peerApiBase",
        sourceId: "auth/rodit",
        result: "failure",
        resultText: e instanceof Error ? e.message : String(e),
      });
    }
    if (cfg.publicApiBase?.trim()) {
      peerApiBase = cfg.publicApiBase.trim().replace(/\/$/, "");
    } else if (peerApiBase) {
      const raw = peerApiBase;
      peerApiBase = normalizePeerApiBase(raw, cfg.publicPort);
      try {
        const u = new URL(raw);
        if (
          !u.port &&
          cfg.publicPort &&
          cfg.publicPort !== 80 &&
          cfg.publicPort !== 443
        ) {
          logger.warn(
            "Rodit peer URL missing port; normalized with ATELIER_PUBLIC_PORT",
            {
              component: "auth",
              operation: "rodit.peerApiBase",
              sourceId: "auth/rodit",
              result: "success",
              resultText: `${raw} → ${peerApiBase}`,
            },
          );
        } else if (!u.port && (!cfg.publicPort || cfg.publicPort === 443)) {
          logger.warn(
            "Rodit peer URL has no port; skill may pin bare host unless request Host carries :port or ATELIER_PUBLIC_PORT is set",
            {
              component: "auth",
              operation: "rodit.peerApiBase",
              sourceId: "auth/rodit",
              result: "failure",
              resultText: raw,
            },
          );
        }
      } catch {
        /* ignore parse */
      }
    }
    if (!peerApiBase && cfg.tier === "main") {
      logger.warn(
        "Rodit enabled on main but subjectuniqueidentifier_url missing/placeholder",
        {
          component: "auth",
          operation: "rodit.peerApiBase",
          sourceId: "auth/rodit",
          result: "failure",
          resultText:
            "skill Canonical will fall back to Host / domain-not-set; fix service RODiT metadata",
        },
      );
    }
    logger.info("RoditClient created", {
      component: "auth",
      operation: "rodit.init",
      result: "success",
      role: "server",
      peerApiBase: peerApiBase ?? undefined,
    });
    return { sdk, client, peerApiBase };
  } catch (e) {
    logger.error(
      "RoditClient.create failed; continuing API-key-only",
      {
        component: "auth",
        operation: "rodit.init",
        sourceId: "auth/rodit",
        result: "error",
        resultText: e instanceof Error ? e.message : String(e),
      },
      e,
    );
    return null;
  }
}
