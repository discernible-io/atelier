import assert from "node:assert/strict";
import { test } from "node:test";
import { authConfigFromParts } from "../src/auth/users.js";
import {
  createRoditFeedPushDeliver,
  pushEndpointToRoditWebhookClaim,
  recipientRoditIdForActor,
} from "../src/feed/rodit-push.js";

test("recipientRoditIdForActor prefers ATELIER_USER_RODITS mapping", () => {
  const auth = authConfigFromParts({
    users: ["alice", "peer0000test"],
    apiKeysRaw: "alice=k",
    userRoditsRaw: "alice=AbCdEfGhIjKl",
  });
  assert.equal(recipientRoditIdForActor(auth, "alice"), "abcdefghijkl");
});

test("pushEndpointToRoditWebhookClaim preserves explicit paths", () => {
  assert.deepEqual(
    pushEndpointToRoditWebhookClaim(
      "https://openclaw.example:7443/hooks/agent",
    ),
    {
      webhookUrl: "openclaw.example:7443/hooks/agent",
      sdkEndpoint: "/webhook",
    },
  );
  assert.deepEqual(pushEndpointToRoditWebhookClaim("https://gw.example:7443"), {
    webhookUrl: "gw.example:7443",
    sdkEndpoint: "/hooks/agent",
  });
});

test("createRoditFeedPushDeliver calls sendWebhookToEndpoint with sessionRoditId", async () => {
  const auth = authConfigFromParts({
    users: ["peer0000test"],
    apiKeysRaw: "peer0000test=peer-key",
  });
  let captured: unknown;
  const deliver = createRoditFeedPushDeliver({
    auth,
    client: {
      sendWebhookToEndpoint: async (
        payload: unknown,
        endpoint: string,
        req: unknown,
        options: unknown,
      ) => {
        captured = { payload, endpoint, req, options };
        return { isValid: true };
      },
    },
  });
  const ok = await deliver({
    actor: "peer0000test",
    endpoint: "https://gw.test/hooks/agent",
    body: JSON.stringify({ actor: "peer0000test", events: [{ seq: 1 }] }),
  });
  assert.equal(ok.ok, true);
  assert.deepEqual(captured, {
    payload: {
      event: "atelier.feed.push",
      data: { actor: "peer0000test", events: [{ seq: 1 }] },
    },
    endpoint: "/webhook",
    req: {
      user: {
        rodit_webhookurl: "gw.test/hooks/agent",
        sub: "atelier;sub=peer0000test",
      },
    },
    options: { sessionRoditId: "peer0000test" },
  });
});
