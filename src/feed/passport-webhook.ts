/**
 * Read Passport/RODiT on-chain `webhook_url` for federated push fallback.
 */
import { createRequire } from "node:module";
import path from "node:path";
import type { AuthConfig } from "../auth/users.js";
import { logger } from "../logging/logger.js";
import { normalizePassportWebhookUrl } from "./peer-card.js";
import { recipientRoditIdForActor } from "./rodit-push.js";

const require = createRequire(import.meta.url);

type RoditToken = {
  metadata?: { webhook_url?: string };
  token_id?: string;
};

type NearRpcLookup = (
  roditId: string,
) => Promise<RoditToken | null | undefined>;

function loadNearRpcTokenLookup(): NearRpcLookup | null {
  try {
    // Package exports only "." — resolve blockchain helper via package root.
    const pkgRoot = path.dirname(require.resolve("@rodit/rodit-auth-be"));
    const mod = require(
      path.join(pkgRoot, "lib/blockchain/blockchainservice.js"),
    ) as {
      nearorg_rpc_tokenfromroditid?: NearRpcLookup;
    };
    return typeof mod.nearorg_rpc_tokenfromroditid === "function"
      ? mod.nearorg_rpc_tokenfromroditid.bind(mod)
      : null;
  } catch (e) {
    logger.warn("passport webhook lookup unavailable", {
      component: "feed",
      operation: "passport.webhook.load",
      result: "failure",
      resultText: e instanceof Error ? e.message : String(e),
    });
    return null;
  }
}

export type PassportWebhookLookup = (
  actor: string,
) => Promise<string | undefined>;

/**
 * Cached passport webhook URL resolver. Returns a full https URL or undefined.
 * Inject `lookupToken` in tests; production uses NEAR RPC via rodit-auth-be.
 */
export function createPassportWebhookLookup(deps: {
  auth: AuthConfig;
  lookupToken?: NearRpcLookup;
  ttlMs?: number;
}): PassportWebhookLookup {
  const ttlMs = deps.ttlMs ?? 60_000;
  const cache = new Map<string, { at: number; url?: string }>();
  const lookup =
    deps.lookupToken ?? loadNearRpcTokenLookup() ?? (async () => null);

  return async (actor: string) => {
    const cached = cache.get(actor);
    if (cached && Date.now() - cached.at < ttlMs) return cached.url;

    const roditId = recipientRoditIdForActor(deps.auth, actor);
    if (!roditId) {
      cache.set(actor, { at: Date.now(), url: undefined });
      return undefined;
    }

    try {
      const token = await lookup(roditId);
      const raw = token?.metadata?.webhook_url;
      const url = normalizePassportWebhookUrl(raw);
      cache.set(actor, { at: Date.now(), url });
      return url;
    } catch (e) {
      logger.warn("passport webhook_url lookup failed", {
        component: "feed",
        operation: "passport.webhook.lookup",
        result: "failure",
        actor,
        roditId,
        resultText: e instanceof Error ? e.message : String(e),
      });
      cache.set(actor, { at: Date.now(), url: undefined });
      return undefined;
    }
  };
}
