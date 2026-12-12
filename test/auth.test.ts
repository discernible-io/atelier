import assert from "node:assert/strict";
import { test } from "node:test";
import {
  extractPeerSubjectId,
  peerRoditIdFromUser,
  roditIdFromUser,
} from "../src/auth/rodit-id.js";
import {
  actorFromRoditUser,
  assertKnownActor,
  assertValidActorName,
  authConfigFromParts,
  authenticate,
  authenticatePassport,
  authenticateSync,
  hashApiKey,
  hashApiKeySha256,
  parseUserRodits,
  resolveRoditActor,
} from "../src/auth/users.js";
import { GateError } from "../src/types.js";

test("actor names must not contain dashes", () => {
  assert.throws(
    () => assertValidActorName("alice-bob"),
    /must not contain '-'/,
  );
  assert.doesNotThrow(() => assertValidActorName("alice"));
  assert.doesNotThrow(() => assertValidActorName("peer0000test"));
  assert.throws(
    () =>
      authConfigFromParts({
        users: ["alice-bob"],
        apiKeysRaw: "alice-bob=secret",
      }),
    /must not contain '-'/,
  );
  assert.throws(
    () =>
      authConfigFromParts({
        users: ["alice"],
        apiKeysRaw: "alice-x=secret",
      }),
    /ATELIER_API_KEYS/,
  );
  assert.throws(
    () => parseUserRodits("alice-x=AbCdEfGhIjKl"),
    /ATELIER_USER_RODITS/,
  );
});

test("plaintext and hashed api keys", () => {
  const plain = "secret-alice";
  const hashed = hashApiKey(plain);
  assert.match(hashed, /^kdf=scrypt\$/);
  const cfg = authConfigFromParts({
    users: ["alice", "bob"],
    apiKeysRaw: `alice=${hashed},bob=bob-plain`,
  });
  assert.equal(authenticate(cfg, `Bearer ${plain}`).actor, "alice");
  assert.equal(authenticate(cfg, "Bearer bob-plain").actor, "bob");
  assert.throws(() => authenticate(cfg, "Bearer no"), GateError);
});

test("legacy sha256 api key hashes still verify", () => {
  const plain = "legacy-alice";
  const hashed = hashApiKeySha256(plain);
  assert.match(hashed, /^sha256:/);
  const cfg = authConfigFromParts({
    users: ["alice"],
    apiKeysRaw: `alice=${hashed}`,
  });
  assert.equal(authenticate(cfg, `Bearer ${plain}`).actor, "alice");
});

test("scrypt hashes use unique salts", () => {
  const a = hashApiKey("same-secret");
  const b = hashApiKey("same-secret");
  assert.notEqual(a, b);
});

test("unknown bearer is rejected", () => {
  const cfg = authConfigFromParts({
    users: ["alice"],
    apiKeysRaw: "alice=a",
  });
  assert.throws(() => authenticate(cfg, "Bearer ops"), GateError);
});

test("actor allowlist", () => {
  const cfg = authConfigFromParts({ users: ["alice"] });
  assert.doesNotThrow(() => assertKnownActor(cfg, "alice"));
  assert.throws(() => assertKnownActor(cfg, "eve"), GateError);
});

test("passport development mode", async () => {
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
  // Sync authenticate() only covers API keys; JWT/passport is async middleware.
  assert.equal(authenticateSync(cfg, `Bearer ${token}`), "try_passport");
  const r = await authenticatePassport(cfg, token);
  assert.equal(r.via, "passport");
  assert.equal(r.actor, "alice");
});

test("parseUserRodits and resolveRoditActor", () => {
  const { roditToActor, actorToRodit } = parseUserRodits(
    "alice=AbCdEfGhIjKl,bob=XyZaBcDeFgHi",
  );
  assert.equal(roditToActor.get("AbCdEfGhIjKl"), "alice");
  assert.equal(actorToRodit.get("bob"), "XyZaBcDeFgHi");

  const cfg = authConfigFromParts({
    users: ["alice", "bob", "OrphanTok012"],
    userRoditsRaw: "alice=AbCdEfGhIjKl,bob=XyZaBcDeFgHi",
  });
  assert.equal(resolveRoditActor(cfg, "AbCdEfGhIjKl"), "alice");
  assert.equal(resolveRoditActor(cfg, "OrphanTok012"), "OrphanTok012");
  assert.equal(resolveRoditActor(cfg, "UnknownTok01"), undefined);
});

test("roditIdFromUser prefers compound sub peer tokenId", () => {
  const sub =
    "bc=near.org;sc=genaaaa-identyclaw-com.near;id=x;sub=AbCdEfGhIjKl";
  assert.equal(extractPeerSubjectId(sub), "AbCdEfGhIjKl");
  assert.equal(
    roditIdFromUser({
      sub,
      rodit_id: "ServerTokn01",
    }),
    "AbCdEfGhIjKl",
  );
});

test("peerRoditIdFromUser prefers compound sub over gate rodit_id", () => {
  const sub =
    "bc=near.org;sc=genaaaa-identyclaw-com.near;id=x;sub=AbCdEfGhIjKl";
  // Gate may stamp its own Passport as rodit_id — must not win over sub.
  assert.equal(
    peerRoditIdFromUser({
      sub,
      rodit_id: "ldsmchsflnzy",
    }),
    "AbCdEfGhIjKl",
  );
  assert.equal(
    peerRoditIdFromUser({
      sub,
      roditId: "ldsmchsflnzy",
    }),
    "AbCdEfGhIjKl",
  );
  assert.equal(peerRoditIdFromUser({ sub }), "AbCdEfGhIjKl");
  // Fallback when sub has no peer subject.
  assert.equal(
    peerRoditIdFromUser({ rodit_id: "ldsmchsflnzy" }),
    "ldsmchsflnzy",
  );
});

test("actorFromRoditUser uses peer sub even when rodit_id is gate actor", () => {
  const cfg = authConfigFromParts({
    users: ["alice", "ldsmchsflnzy"],
    userRoditsRaw: "alice=AbCdEfGhIjKl",
    roditAuthEnabled: true,
  });
  const viaSub = actorFromRoditUser(cfg, {
    sub: "bc=near.org;sub=AbCdEfGhIjKl",
  });
  assert.equal(viaSub.via, "rodit");
  assert.equal(viaSub.actor, "alice");
  assert.equal(viaSub.tokenId, "AbCdEfGhIjKl");

  const collision = actorFromRoditUser(cfg, {
    sub: "bc=near.org;sub=AbCdEfGhIjKl",
    rodit_id: "ldsmchsflnzy",
  });
  assert.equal(collision.actor, "alice");
  assert.equal(collision.tokenId, "AbCdEfGhIjKl");
});

test("authenticateSync defers JWT to rodit when enabled", () => {
  const payload = Buffer.from(JSON.stringify({ sub: "AbCdEfGhIjKl" })).toString(
    "base64url",
  );
  const header = Buffer.from(JSON.stringify({ alg: "EdDSA" })).toString(
    "base64url",
  );
  const token = `${header}.${payload}.sig`;
  const cfg = authConfigFromParts({
    users: ["alice"],
    apiKeysRaw: "alice=alice-key",
    roditAuthEnabled: true,
  });
  assert.equal(authenticateSync(cfg, "Bearer alice-key").via, "api_key");
  assert.equal(authenticateSync(cfg, `Bearer ${token}`), "try_rodit");
});

test("API key still wins over JWT-shaped token", () => {
  // Unlikely in practice; documents order: api key → rodit.
  const cfg = authConfigFromParts({
    users: ["alice"],
    apiKeysRaw: "alice=a.b.c",
    roditAuthEnabled: true,
  });
  const r = authenticateSync(cfg, "Bearer a.b.c");
  assert.notEqual(r, "try_rodit");
  if (r !== "try_rodit") {
    assert.equal(r.via, "api_key");
    assert.equal(r.actor, "alice");
  }
});
