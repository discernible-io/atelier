import assert from "node:assert/strict";
import { test } from "node:test";
import {
  assertKnownActor,
  authConfigFromParts,
  authenticate,
  hashApiKey,
} from "../src/auth/users.js";
import { GateError } from "../src/types.js";

test("plaintext and hashed api keys", () => {
  const plain = "secret-alice";
  const hashed = hashApiKey(plain);
  const cfg = authConfigFromParts({
    users: ["alice", "bob"],
    apiKeysRaw: `alice=${hashed},bob=bob-plain`,
  });
  assert.equal(authenticate(cfg, `Bearer ${plain}`).actor, "alice");
  assert.equal(authenticate(cfg, "Bearer bob-plain").actor, "bob");
  assert.throws(() => authenticate(cfg, "Bearer no"), GateError);
});

test("breakglass", () => {
  const cfg = authConfigFromParts({
    users: ["alice"],
    apiKeysRaw: "alice=a",
    breakglassKey: "ops",
  });
  const r = authenticate(cfg, "Bearer ops");
  assert.equal(r.breakglass, true);
  assert.equal(r.actor, "breakglass");
});

test("actor allowlist", () => {
  const cfg = authConfigFromParts({ users: ["alice"] });
  assert.doesNotThrow(() => assertKnownActor(cfg, "alice"));
  assert.throws(() => assertKnownActor(cfg, "eve"), GateError);
});

test("passport development mode", () => {
  const payload = Buffer.from(
    JSON.stringify({
      actor_id: "alice",
      exp: Math.floor(Date.now() / 1000) + 60,
    }),
  ).toString("base64url");
  const header = Buffer.from(
    JSON.stringify({ alg: "none", typ: "JWT" }),
  ).toString("base64url");
  const token = `${header}.${payload}.`;
  const cfg = authConfigFromParts({
    users: ["alice"],
    passport: { enabled: true, dev: true, actorClaim: "actor_id" },
  });
  const r = authenticate(cfg, `Bearer ${token}`);
  assert.equal(r.via, "passport");
  assert.equal(r.actor, "alice");
});
