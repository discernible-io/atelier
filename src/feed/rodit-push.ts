/**
 * Federated (Passport/RODiT) feed push — `@rodit/rodit-auth-be` outbound webhooks.
 * Same signing contract as IdentyClaw home (idclawserver) / lastcradle-be: Ed25519
 * over hashed payload+timestamp, not Standard Webhooks (API-key path).
 */
import type { AuthConfig } from "../auth/users.js";
import type { RoditClientLike } from "../auth/rodit-cjs.js";
import type { RoditPushDeliverer } from "./push.js";

const DEFAULT_PATHLESS_ENDPOINT = "/hooks/agent";

/** Map workshop actor → peer Passport token id for session lookup. */
export function recipientRoditIdForActor(
  auth: AuthConfig,
  actor: string,
): string | undefined {
  const mapped = auth.actorToRodit.get(actor);
  if (mapped) return mapped.toLowerCase();
  if (!auth.users.includes(actor)) return undefined;
  const lower = actor.toLowerCase();
  if (auth.roditToActor.has(lower)) return lower;
  return lower;
}

/**
 * Express `req.user.rodit_webhookurl` claim shape (host[:port][/path], often no scheme).
 */
export function pushEndpointToRoditWebhookClaim(pushEndpoint: string): {
  webhookUrl: string;
  sdkEndpoint: string;
} {
  const parsed = new URL(pushEndpoint);
  const host = parsed.host;
  const path = parsed.pathname.replace(/\/+$/, "") || "";
  if (path && path !== "/") {
    return { webhookUrl: `${host}${path}`, sdkEndpoint: "/webhook" };
  }
  return { webhookUrl: host, sdkEndpoint: DEFAULT_PATHLESS_ENDPOINT };
}

export function createRoditFeedPushDeliver(deps: {
  client: RoditClientLike;
  auth: AuthConfig;
}): RoditPushDeliverer {
  const send = deps.client.sendWebhookToEndpoint;
  if (!send) {
    return async () => ({
      ok: false,
      error: "rodit sendWebhookToEndpoint unavailable",
    });
  }

  return async ({ actor, endpoint, body }) => {
    const peerRoditId = recipientRoditIdForActor(deps.auth, actor);
    if (!peerRoditId) {
      return {
        ok: false,
        error: `no federated rodit identity for actor "${actor}" (API-key actors need rotate_push_secret)`,
      };
    }

    let envelope: { actor: string; events: unknown[] };
    try {
      envelope = JSON.parse(body) as { actor: string; events: unknown[] };
    } catch {
      return { ok: false, error: "invalid push JSON body" };
    }

    const { webhookUrl, sdkEndpoint } = pushEndpointToRoditWebhookClaim(endpoint);
    const req = {
      user: {
        rodit_webhookurl: webhookUrl,
        sub: `atelier;sub=${peerRoditId}`,
      },
    };

    const payload = {
      event: "atelier.feed.push",
      data: envelope,
    };

    try {
      const result = (await send.call(
        deps.client,
        payload,
        sdkEndpoint,
        req,
        { sessionRoditId: peerRoditId },
      )) as { isValid?: boolean; error?: { message?: string; code?: string } };
      if (result?.isValid) return { ok: true };
      const msg =
        result?.error?.message ??
        result?.error?.code ??
        "rodit webhook delivery failed";
      return { ok: false, error: String(msg) };
    } catch (e) {
      return {
        ok: false,
        error: e instanceof Error ? e.message : String(e),
      };
    }
  };
}