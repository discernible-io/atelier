import fs from "node:fs";
import path from "node:path";
import type { AtelierConfig } from "../config.js";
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
};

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
    logger.info("RoditClient created", {
      component: "auth",
      operation: "rodit.init",
      result: "success",
      role: "server",
    });
    return { sdk, client };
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
