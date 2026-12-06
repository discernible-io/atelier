import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import session from "express-session";
import type { AtelierConfig } from "../config.js";
import { logger } from "../logging/logger.js";
import {
  type RoditClientLike,
  type RoditSdk,
  loadRoditSdk,
} from "./rodit-cjs.js";

export type RoditRuntime = {
  sdk: RoditSdk;
  client: RoditClientLike;
};

const require = createRequire(import.meta.url);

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

  const hasEnvCreds = Boolean(process.env.NEAR_CREDENTIALS_JSON_B64?.trim());
  const credFile = process.env.NEAR_CREDENTIALS_FILE_PATH?.trim();
  const hasFileCreds = Boolean(credFile && fs.existsSync(credFile));
  if (!hasEnvCreds && !hasFileCreds) {
    logger.warn("Rodit auth enabled but NEAR credentials missing", {
      component: "auth",
      operation: "rodit.init",
      result: "failure",
      resultText:
        "set NEAR_CREDENTIALS_JSON_B64 or NEAR_CREDENTIALS_FILE_PATH; continuing API-key-only",
    });
    return null;
  }

  // Ensure node-config sees a session DB path under atelier data root.
  const sessionDb = path.join(cfg.dataRoot, "sessions.sqlite");
  fs.mkdirSync(path.dirname(sessionDb), { recursive: true });
  if (!process.env.API_DEFAULT_OPTIONS_DB_PATH) {
    process.env.API_DEFAULT_OPTIONS_DB_PATH = sessionDb;
  }

  const sdk = loadRoditSdk();

  try {
    const connectSqlite3 = require("connect-sqlite3") as (
      s: typeof session,
    ) => typeof session.Store;
    const SQLiteStore = connectSqlite3(session) as unknown as new (opts: {
      db: string;
      dir: string;
      table?: string;
    }) => session.Store;
    const dbPath = process.env.API_DEFAULT_OPTIONS_DB_PATH || sessionDb;
    const store = new SQLiteStore({
      db: path.basename(dbPath),
      dir: path.dirname(dbPath),
      table: "sessions",
    });
    sdk.setExpressSessionStore(store);
    logger.info("Rodit SQLite session store configured", {
      component: "auth",
      operation: "rodit.sessionStore",
      result: "success",
      dbPath,
    });
  } catch (e) {
    logger.warn("Rodit session store setup failed; SDK may use memory", {
      component: "auth",
      operation: "rodit.sessionStore",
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
        result: "error",
        resultText: e instanceof Error ? e.message : String(e),
      },
      e,
    );
    return null;
  }
}
