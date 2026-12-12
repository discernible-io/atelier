/**
 * Read Passport/RODiT on-chain `webhook_url` for federated push fallback.
 */
import { createRequire } from "node:module";
import path from "node:path";
import type { AuthConfig } from "../auth/users.js";
import { logger } from "../logging/logger.js";
import {
  NearRpcBudgetExceededError,
  type NearRpcBudgetStore,
} from "../store/near-rpc-budget.js";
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
      sourceId: "feed/passport-webhook",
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
 * Inject `lookupToken` in tests; runtime uses NEAR RPC via rodit-auth-be.
 */
export function createPassportWebhookLookup(deps: {
  auth: AuthConfig;
  lookupToken?: NearRpcLookup;
  ttlMs?: number;
  /** Outbound NEAR RPC deadline; wraps injected/SDK lookup. */
  rpcTimeoutMs?: number;
  /** When set, each lookup charges one NEAR RPC budget unit. */
  budget?: NearRpcBudgetStore;
}): PassportWebhookLookup {
  const ttlMs = deps.ttlMs ?? 60_000;
  const timeoutMs = deps.rpcTimeoutMs ?? 10_000;
  const cache = new Map<string, { at: number; url?: string }>();
  const rawLookup =
    deps.lookupToken ?? loadNearRpcTokenLookup() ?? (async () => null);

  const lookup: NearRpcLookup = async (roditId) => {
    return await Promise.race([
      rawLookup(roditId),
      new Promise<never>((_, reject) => {
        setTimeout(
          () =>
            reject(
              new Error(`NEAR RPC lookup timed out after ${timeoutMs}ms`),
            ),
          timeoutMs,
        );
      }),
    ]);
  };

  return async (actor: string) => {
    const cached = cache.get(actor);
    if (cached && Date.now() - cached.at < ttlMs) return cached.url;

    const roditId = recipientRoditIdForActor(deps.auth, actor);
    if (!roditId) {
      cache.set(actor, { at: Date.now(), url: undefined });
      return undefined;
    }

    try {
      if (deps.budget) {
        deps.budget.charge(actor);
      }
      const token = await lookup(roditId);
      const raw = token?.metadata?.webhook_url;
      const url = normalizePassportWebhookUrl(raw);
      cache.set(actor, { at: Date.now(), url });
      return url;
    } catch (e) {
      if (e instanceof NearRpcBudgetExceededError) {
        logger.warn("passport webhook_url lookup blocked by budget", {
          component: "feed",
          operation: "passport.webhook.lookup",
          sourceId: "feed/passport-webhook",
          result: "failure",
          actor,
          roditId,
          resultText: e.message,
          errorCode: e.code,
          scope: e.scope,
        });
      } else {
        logger.warn("passport webhook_url lookup failed", {
          component: "feed",
          operation: "passport.webhook.lookup",
          sourceId: "feed/passport-webhook",
          result: e instanceof Error && /timed out/i.test(e.message)
            ? "source_error"
            : "failure",
          actor,
          roditId,
          resultText: e instanceof Error ? e.message : String(e),
        });
      }
      cache.set(actor, { at: Date.now(), url: undefined });
      return undefined;
    }
  };
}
