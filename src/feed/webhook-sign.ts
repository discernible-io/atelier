import { createHmac, randomUUID } from "node:crypto";

/**
 * Standard Webhooks signing for API-key push delivery (Svix-compatible).
 * Passport/RODiT push uses {@link RoditWebhookSigner} in push.ts — not this helper.
 *
 * Signed payload: `${webhookId}.${timestamp}.${body}` with the same secret bytes
 * as legacy `X-Atelier-Signature` (utf-8 push secret from rotate_push_secret).
 *
 * The gate stores/signs with the 64-char hex string as UTF-8 key material (not
 * decoded bytes). Official SDKs expect `whsec_` + base64(key bytes) — use
 * {@link hexPushSecretToWhsec} so decode yields the same UTF-8 hex key.
 */

/** `whsec_` + base64(UTF-8 bytes of the hex push secret) for Standard Webhooks SDKs. */
export function hexPushSecretToWhsec(hexSecret: string): string {
  return `whsec_${Buffer.from(hexSecret, "utf8").toString("base64")}`;
}

export function signStandardWebhooksPush(
  secret: string,
  body: string,
  nowSec = Math.floor(Date.now() / 1000),
): { webhookId: string; timestamp: string; headers: Record<string, string> } {
  const webhookId = randomUUID();
  const timestamp = String(nowSec);
  const toSign = `${webhookId}.${timestamp}.${body}`;
  const digest = createHmac("sha256", secret)
    .update(toSign, "utf8")
    .digest("base64");
  return {
    webhookId,
    timestamp,
    headers: {
      "content-type": "application/json",
      "webhook-id": webhookId,
      "webhook-timestamp": timestamp,
      "webhook-signature": `v1,${digest}`,
    },
  };
}

/** Verifier helper for tests and receiver documentation. */
export function verifyStandardWebhooksPush(input: {
  secret: string;
  webhookId: string;
  timestamp: string;
  body: string;
  signatureHeader: string;
  maxSkewSec?: number;
  nowSec?: number;
}): boolean {
  const {
    secret,
    webhookId,
    timestamp,
    body,
    signatureHeader,
    maxSkewSec = 300,
    nowSec = Math.floor(Date.now() / 1000),
  } = input;
  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || Math.abs(nowSec - ts) > maxSkewSec) return false;
  const toSign = `${webhookId}.${timestamp}.${body}`;
  const expected = createHmac("sha256", secret)
    .update(toSign, "utf8")
    .digest("base64");
  for (const part of signatureHeader.split(" ")) {
    const [version, sig] = part.split(",", 2);
    if (version === "v1" && sig === expected) return true;
  }
  return false;
}
