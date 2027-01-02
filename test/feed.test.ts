import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import fs from "node:fs";
import { type Server, createServer } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { authConfigFromParts } from "../src/auth/users.js";
import { FeedPusher } from "../src/feed/push.js";
import { verifyStandardWebhooksPush } from "../src/feed/webhook-sign.js";
import { GitStore } from "../src/git/store.js";
import { createApp } from "../src/http/app.js";
import { AtelierService } from "../src/service.js";
import { WatchStore } from "../src/store/watches.js";

const require2 = createRequire(import.meta.url);
const nacl = require2("tweetnacl") as {
  sign: {
    keyPair: () => { secretKey: Uint8Array; publicKey: Uint8Array };
    detached: {
      (m: Uint8Array, sk: Uint8Array): Uint8Array;
      verify: (m: Uint8Array, sig: Uint8Array, pk: Uint8Array) => boolean;
    };
  };
};

// Proper nacl keypairs (secretKey = 64 bytes: seed + derived public half).
// peer0000test has NO ATELIER_USER_RODITS entry — federated peers are not
// pre-listed; their actor id IS their Passport token id.
const ALICE_TOKEN_ID = "AbCdEfGhIjKl";
const BOB_TOKEN_ID = "BbCdEfGhIjK0";
const PEER_TOKEN_ID = "peer0000test";
const keys = new Map<string, { secret: Uint8Array; pub: Uint8Array }>(
  ["alice", "bob", "peer0000test"].map((a) => {
    const kp = nacl.sign.keyPair();
    return [a, { secret: kp.secretKey, pub: kp.publicKey }];
  }),
);

const tokenIdOf = (actor: string): string =>
  actor === "alice"
    ? ALICE_TOKEN_ID
    : actor === "bob"
      ? BOB_TOKEN_ID
      : PEER_TOKEN_ID;

/** Sign a canonical mutation request as an actor would via @rodit/sign-file. */
function signFilesign(
  actor: string,
  op: string,
  body: Record<string, unknown>,
): unknown {
  const tokenId = tokenIdOf(actor);
  const { canonicalize } = require2("@rodit/verify-signature") as {
    canonicalize: (v: unknown) => string;
  };
  const { filesign: _omit, ...rest } = body;
  const request = canonicalize({ op, ...rest });
  const kp = keys.get(actor);
  if (!kp) throw new Error(`no filesign key for ${actor}`);
  const { secret, pub } = kp;
  const envelope = {
    profile: "identyclaw.filesign.v1",
    roditId: tokenId.toLowerCase(),
    keyRef: `rodit:${tokenId.toLowerCase()}`,
    addressee: `atelier:${(body.base_sha as string) ?? ""}`,
    timestamp: new Date().toISOString(),
    noncetsHex: "ab".repeat(32).toUpperCase(),
    hashAlg: "sha256",
    hash: createHash("sha256").update(request, "utf8").digest("hex"),
    mode: "raw",
    claim: { type: "authorship", statement: "I authored this change" },
  };
  const bytes = new TextEncoder().encode(canonicalize(envelope));
  const sig = nacl.sign.detached(bytes, secret);
  return {
    envelope,
    agentSig: Buffer.from(sig).toString("base64"),
    publicKey: Buffer.from(pub).toString("base64"),
    request,
  };
}

let tmp: string;
let service: AtelierService;
let store: GitStore;
let watches: WatchStore;
let pushDir: string;
let server: Server;
let base: string;
const aliceKey = "alice-dev-key";
const bobKey = "bob-dev-key";

let aliceAuth: Record<string, string>;
let bobAuth: Record<string, string>;

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "atelier-feed-"));
  const bareDir = path.join(tmp, "canonical.git");
  const workTree = path.join(tmp, "worktree");
  const idempotencyDir = path.join(tmp, "idempotency");
  pushDir = path.join(tmp, "feed-push");
  store = new GitStore({ bareDir, workTree });
  store.initIfNeeded();
  store.writeUsersAllowlist(["alice", "bob"]);

  const auth = authConfigFromParts({
    users: ["alice", "bob", "peer0000test"],
    apiKeysRaw: `alice=${aliceKey},bob=${bobKey},peer0000test=peer-key`,
    userRoditsRaw: `alice=${ALICE_TOKEN_ID},bob=${BOB_TOKEN_ID}`,
  });
  watches = new WatchStore(path.join(tmp, "watches"));
  service = new AtelierService(store, {
    requireBaseSha: true,
    auth,
    idempotencyDir,
    watches,
  });
  service.ensureWorkflowMirror("atelier", "");

  const { FeedCommitWaiters } = await import("../src/feed/waiters.js");
  const feedWaiters = new FeedCommitWaiters();
  store.onCommit = () => feedWaiters.notify();
  const app = createApp(service, auth, { watches, feedWaiters });
  await new Promise<void>((resolve) => {
    server = app.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address() as AddressInfo;
  base = `http://127.0.0.1:${addr.port}`;
  aliceAuth = { authorization: `Bearer ${aliceKey}` };
  bobAuth = { authorization: `Bearer ${bobKey}` };
});

after(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
  fs.rmSync(tmp, { recursive: true, force: true });
});

async function api(
  method: string,
  p: string,
  body?: unknown,
  headers: Record<string, string> = {},
) {
  const res = await fetch(`${base}${p}`, {
    method,
    headers: {
      "content-type": "application/json",
      ...headers,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json };
}

const tip = async () =>
  (await api("GET", "/v1/tip", undefined, aliceAuth)).json.sha as string;

const feed = (since: string, headers: Record<string, string>, extra = "") =>
  api(
    "GET",
    `/v1/feed?since=${encodeURIComponent(since)}${extra}`,
    undefined,
    headers,
  );

const eventTypes = (events: { type: string }[]) => events.map((e) => e.type);

test("feed projects create/claim/patch with types, changed_fields, tip; resumable", async () => {
  const t0 = await tip();
  const created = await api(
    "POST",
    "/v1/work",
    {
      beneficiary: "alice",
      team: "atelier",
      summary: "[infra] feed fixture",
      success_criteria: "feed shows it",
      base_sha: t0,
    },
    aliceAuth,
  );
  assert.equal(created.status, 201);
  const workId = created.json.piece.id as string;

  const t1 = await tip();
  const claimed = await api(
    "POST",
    `/v1/work/${workId}/claim`,
    { due_date: "2030-01-01", base_sha: t1 },
    bobAuth,
  );
  assert.equal(claimed.status, 200);

  const t2 = await tip();
  const patched = await api(
    "PATCH",
    `/v1/work/${workId}`,
    { notes: "bob was here", base_sha: t2 },
    bobAuth,
  );
  assert.equal(patched.status, 200);

  // Alice owns the doc → all three events in her feed, oldest → newest.
  const f1 = await feed(t0, aliceAuth);
  assert.equal(f1.status, 200);
  const events = f1.json.events;
  assert.equal(eventTypes(events)[0], "create");
  assert.equal(eventTypes(events)[1], "claim");
  assert.equal(eventTypes(events)[2], "patch");
  const patchEv = events[2];
  assert.deepEqual(patchEv.changed_fields, ["notes"]);
  assert.equal(patchEv.piece, workId);
  assert.equal(patchEv.by, "bob");
  // tip embedded == the commit sha == base_sha for immediate action (A9)
  assert.equal(patchEv.tip, f1.json.next);

  // Resume: pass next as since → only events AFTER it; then redeliver from t0 → identical prefix.
  const f2 = await feed(f1.json.next, aliceAuth);
  assert.ok(
    !f2.json.events.some((e: { seq: string }) => e.seq === events[0].seq),
  );
  const f1again = await feed(t0, aliceAuth);
  assert.deepEqual(eventTypes(f1again.json.events), eventTypes(events));
});

test("every actor sees a newly Communicated close regardless of watches", async () => {
  await api(
    "PUT",
    "/v1/feed/watches",
    { pieces: [], teams: [], prefixes: [], confirm_wipe: true },
    bobAuth,
  );
  const t = await tip();
  const created = await api(
    "POST",
    "/v1/work",
    {
      beneficiary: "alice",
      team: "atelier",
      summary: "workshop communicate broadcast",
      success_criteria: "sc",
      base_sha: t,
    },
    aliceAuth,
  );
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const id = created.json.piece.id as string;
  const claimed = await api(
    "POST",
    `/v1/work/${id}/claim`,
    { due_date: "2099-01-01", base_sha: await tip() },
    aliceAuth,
  );
  assert.equal(claimed.status, 200, JSON.stringify(claimed.json));
  const beforeClose = await tip();
  const closed = await api(
    "POST",
    `/v1/work/${id}/events/communicate`,
    { base_sha: beforeClose },
    aliceAuth,
  );
  assert.equal(closed.status, 200, JSON.stringify(closed.json));

  const bobFeed = await feed(t, bobAuth);
  assert.equal(bobFeed.status, 200);
  const bobForPiece = bobFeed.json.events.filter(
    (e: { piece: string }) => e.piece === id,
  );
  assert.deepEqual(
    bobForPiece.map((e: { type: string }) => e.type),
    ["communicate"],
  );

  const patched = await api(
    "PATCH",
    `/v1/work/${id}`,
    { notes: "after communicate", base_sha: await tip() },
    aliceAuth,
  );
  assert.equal(patched.status, 200, JSON.stringify(patched.json));
  const bobAfter = await feed(beforeClose, bobAuth);
  assert.deepEqual(
    bobAfter.json.events
      .filter((e: { piece: string }) => e.piece === id)
      .map((e: { type: string }) => e.type),
    ["communicate"],
  );
});

test("feed is scoped per actor: bob sees alice's doc only after touching it", async () => {
  // Bob claimed + patched in test 1 → touched; a fresh unrelated doc is invisible.
  const t = await tip();
  const other = await api(
    "POST",
    "/v1/work",
    {
      beneficiary: "alice",
      team: "atelier",
      summary: "[infra] alice-only doc",
      success_criteria: "sc",
      base_sha: t,
    },
    aliceAuth,
  );
  assert.equal(other.status, 201);

  const f = await feed(t, bobAuth);
  assert.ok(
    !f.json.events.some(
      (e: { piece: string }) => e.piece === other.json.piece.id,
    ),
  );
});

test("deletions surface as typed tombstone events (A4)", async () => {
  const t = await tip();
  const created = await api(
    "POST",
    "/v1/work",
    {
      beneficiary: "alice",
      team: "atelier",
      summary: "[infra] doomed doc",
      success_criteria: "sc",
      base_sha: t,
    },
    aliceAuth,
  );
  const workId = created.json.piece.id as string;
  const path = created.json.piece.path as string;

  // Out-of-band deletion (what the service layer cannot see) — git records it.
  const t2 = await tip();
  store.writeFiles([{ path, content: null }], `delete ${workId}`, "bob", t2);

  const after = await feed(t, aliceAuth);
  const del = after.json.events.filter(
    (e: { type: string }) => e.type === "deleted",
  );
  assert.equal(del.length, 1);
  assert.equal(del[0].piece, workId);
  // tombstone keeps event-time team + summary from the parent blob
  assert.equal(del[0].summary, "[infra] doomed doc");
});

test("unknown since triggers the rewind contract (A5)", async () => {
  const f = await feed(`${"0".repeat(40)}`, aliceAuth);
  assert.equal(f.status, 200);
  assert.equal(f.json.rewind, true);
  assert.ok(f.json.oldest_available);
  assert.ok(/^[0-9a-f]{40}$/.test(f.json.oldest_available));
});

test("team watches catch future docs; prefixes catch cross-team topics; mutes unwatch", async () => {
  // Bob watches the atelier team + [infra] prefix before any relevant doc exists.
  const w = await api(
    "PUT",
    "/v1/feed/watches",
    { teams: ["atelier"], prefixes: ["[infra]"] },
    bobAuth,
  );
  assert.equal(w.status, 200);
  assert.deepEqual(w.json.watches.teams, ["atelier"]);

  const t = await tip();
  // Doc 1: bob never touched it, team watch must catch it (future doc, A2).
  const d1 = await api(
    "POST",
    "/v1/work",
    {
      beneficiary: "alice",
      team: "atelier",
      summary: "untagged future work",
      success_criteria: "sc",
      base_sha: t,
    },
    aliceAuth,
  );
  // Doc 2: different team, but [infra] prefix matches the watch.
  const t2 = await tip();
  const d2 = await api(
    "POST",
    "/v1/work",
    {
      beneficiary: "alice",
      team: "atelier",
      summary: "[infra] cross-check doc",
      success_criteria: "sc",
      base_sha: t2,
    },
    aliceAuth,
  );
  assert.equal(d2.status, 201);

  const f = await feed(t, bobAuth);
  const docs = f.json.events.map((e: { piece: string }) => e.piece);
  assert.ok(docs.includes(d1.json.piece.id), "team watch catches future doc");
  assert.ok(
    docs.includes(d2.json.piece.id),
    "prefix watch catches cross-team topic",
  );

  // 1.6.0: mutes are gone — "unwatch" narrows the watch sets. Drop the
  // team watch: d1 (team-only match) disappears; d2 stays via [infra].
  const w2 = await api(
    "PUT",
    "/v1/feed/watches",
    { prefixes: ["[infra]"] },
    bobAuth,
  );
  assert.equal(w2.status, 200);
  const f2 = await feed(t, bobAuth);
  assert.ok(
    !f2.json.events.some(
      (e: { piece: string }) => e.piece === d1.json.piece.id,
    ),
    "dropped team watch no longer catches d1",
  );
  assert.ok(
    f2.json.events.some((e: { piece: string }) => e.piece === d2.json.piece.id),
    "prefix watch still catches d2",
  );
});

test("scopes removed 1.6.0: scope= is rejected with a teaching error", async () => {
  const noSince = await api("GET", "/v1/feed?scope=all", undefined, aliceAuth);
  assert.equal(noSince.status, 400);
  assert.equal(noSince.json.error.code, "INVALID_FIELD");
  assert.match(noSince.json.error.message, /filter client-side/);
  const badScope = await api(
    "GET",
    "/v1/feed?scope=bogus",
    undefined,
    aliceAuth,
  );
  assert.equal(badScope.status, 400);
  assert.equal(badScope.json.error.code, "INVALID_FIELD");
  // since-less read = NEWEST page (one-call bootstrap), 200.
  const bootstrap = await api("GET", "/v1/feed", undefined, aliceAuth);
  assert.equal(bootstrap.status, 200);
});

test("due_passed derived events surface stale due dates without cron (A11)", async () => {
  const t = await tip();
  // Ruling 4: the API no longer creates past-dated pieces — a stale date
  // arrives as HISTORY (pre-ruling legacy data), which is exactly the class
  // due_passed exists to surface. Seed one through the store write path.
  store.writeFiles(
    [
      {
        path: "work/legacy-stale-a11.md",
        content: `---
id: legacy-stale-a11
kind: work
status: Open
rodit_id: alice
owner: alice
beneficiary: alice
team: atelier
due_date: "2020-01-01"
events:
  - at: "${new Date().toISOString()}"
    by: alice
    type: create
---
## Summary

already late (legacy stale date)

## Success Criteria

sc

## Notes

seeded as legacy history for the A11 derived-event contract

## Links
`,
      },
    ],
    "seed legacy stale piece (A11 fixture)\n\nActor: alice",
    "alice",
    t,
  );

  const f = await feed(t, aliceAuth);
  const due = f.json.events.filter(
    (e: { type: string }) => e.type === "due_passed",
  );
  assert.equal(due.length, 1);
  assert.equal(due[0].piece, "legacy-stale-a11");
  assert.equal(due[0].derived, true);
  // A derived seq must never become the resume cursor.
  assert.notEqual(f.json.next, due[0].seq);
});

test("ruling 4: the API rejects creating a past-dated piece", async () => {
  const t = await tip();
  const stale = await api(
    "POST",
    "/v1/work",
    {
      beneficiary: "alice",
      team: "atelier",
      owner: "alice",
      due_date: "2020-01-01",
      summary: "already late",
      success_criteria: "sc",
      base_sha: t,
    },
    aliceAuth,
  );
  assert.equal(stale.status, 400);
  assert.equal(stale.json.error.code, "INVALID_DUE_DATE");
});

test("watch validation: unknown team/doc rejected", async () => {
  const badTeam = await api(
    "PUT",
    "/v1/feed/watches",
    { teams: ["nope"] },
    aliceAuth,
  );
  assert.equal(badTeam.status, 400);
  assert.equal(badTeam.json.error.code, "UNKNOWN_TEAM");
  const badDoc = await api(
    "PUT",
    "/v1/feed/watches",
    { pieces: ["01NOPE"] },
    aliceAuth,
  );
  assert.equal(badDoc.status, 400);
});

test("push tail delivers HMAC-signed envelopes; refuses unsigned delivery", async () => {
  const received: { headers: Record<string, string>; body: string }[] = [];
  const http = await new Promise<Server>((resolve) => {
    const h = createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => {
        raw += c;
      });
      req.on("end", () => {
        received.push({
          headers: req.headers as Record<string, string>,
          body: raw,
        });
        res.statusCode = 200;
        res.end("ok");
      });
    });
    h.listen(0, "127.0.0.1", () => resolve(h));
  });
  const port = (http.address() as AddressInfo).port;

  // Watch PUTs are full-replacement: keep the team watch across updates.
  const pushCfg = {
    teams: ["atelier"],
    push: { webhook_url: `http://127.0.0.1:${port}/hook` },
  };

  // Bob configures push without a secret → tail must never send unsigned.
  const w = await api("PUT", "/v1/feed/watches", pushCfg, bobAuth);
  assert.equal(w.status, 200);
  assert.equal(w.json.watches.push.has_push_secret, false);

  const pusher = new FeedPusher({
    store,
    watches,
    listPieces: () => service.listAll(),
    stateDir: pushDir,
    intervalMs: 15_000,
  });
  // The capture server must close even when an assertion throws, or the
  // test runner hangs on the open handle.
  try {
    await pusher.tick(); // first run: starts from tip, delivers nothing
    assert.equal(received.length, 0);

    // Rotate secret → next tick delivers signed envelope for bob's watches.
    const rot = await api(
      "PUT",
      "/v1/feed/watches",
      { ...pushCfg, rotate_push_secret: true },
      bobAuth,
    );
    assert.equal(rot.status, 200);
    const secret = rot.json.push_secret as string;
    assert.ok(/^[0-9a-f]{64}$/.test(secret));
    assert.equal(rot.json.watches.push.has_push_secret, true);
    const whsec = rot.json.push_secret_whsec as string;
    assert.ok(
      typeof whsec === "string" && whsec.startsWith("whsec_"),
      "rotate returns push_secret_whsec for Standard Webhooks SDKs",
    );
    assert.equal(
      whsec,
      `whsec_${Buffer.from(secret, "utf8").toString("base64")}`,
    );

    const before = await tip();
    await api(
      "POST",
      "/v1/work",
      {
        beneficiary: "alice",
        team: "atelier",
        summary: "push bait",
        success_criteria: "sc",
        base_sha: before,
      },
      aliceAuth,
    );

    const outcomes = await pusher.tick();
    const bobOutcome = outcomes.find((o) => o.actor === "bob");
    assert.ok(bobOutcome, "bob expected in push outcomes");
    assert.equal(bobOutcome.sent, 1, `send failed: ${bobOutcome.error}`);
    assert.equal(
      bobOutcome.delivered,
      1,
      "deprecated delivered twin matches sent",
    );
    assert.equal(received.length, 1);

    const whId = received[0].headers["webhook-id"];
    const whTs = received[0].headers["webhook-timestamp"];
    const whSig = received[0].headers["webhook-signature"];
    assert.ok(whId);
    assert.ok(whTs);
    assert.ok(whSig?.startsWith("v1,"));
    assert.equal(received[0].headers["x-atelier-signature"], undefined);
    assert.ok(
      verifyStandardWebhooksPush({
        secret,
        webhookId: whId,
        timestamp: whTs,
        body: received[0].body,
        signatureHeader: whSig,
        maxSkewSec: 300,
        nowSec: Number(whTs),
      }),
    );
    const payload = JSON.parse(received[0].body) as {
      actor: string;
      events: unknown[];
    };
    assert.equal(payload.actor, "bob");
    assert.ok(payload.events.length > 0);

    // No new commits → replay sends nothing.
    const replay = await pusher.tick();
    const sentReplay = replay.filter((o) => o.sent > 0);
    assert.equal(sentReplay.length, 0);
    assert.equal(received.length, 1);
  } finally {
    await new Promise<void>((resolve) => http.close(() => resolve()));
  }
});

test("armed webhook receives communicate even with empty watches", async () => {
  const received: { body: string }[] = [];
  const http = await new Promise<Server>((resolve) => {
    const h = createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => {
        raw += c;
      });
      req.on("end", () => {
        received.push({ body: raw });
        res.statusCode = 200;
        res.end("ok");
      });
    });
    h.listen(0, "127.0.0.1", () => resolve(h));
  });
  const port = (http.address() as AddressInfo).port;
  const pushCfg = {
    pieces: [],
    teams: [],
    prefixes: [],
    confirm_wipe: true,
    push: { webhook_url: `http://127.0.0.1:${port}/hook` },
    rotate_push_secret: true,
  };
  try {
    const rot = await api("PUT", "/v1/feed/watches", pushCfg, bobAuth);
    assert.equal(rot.status, 200, JSON.stringify(rot.json));
    const pusher = new FeedPusher({
      store,
      watches,
      listPieces: () => service.listAll(),
      stateDir: path.join(tmp, "feed-push-communicate"),
      intervalMs: 15_000,
    });
    await pusher.tick();
    const created = await api(
      "POST",
      "/v1/work",
      {
        beneficiary: "alice",
        team: "atelier",
        summary: "communicate webhook bait",
        success_criteria: "sc",
        base_sha: await tip(),
      },
      aliceAuth,
    );
    assert.equal(created.status, 201, JSON.stringify(created.json));
    const id = created.json.piece.id as string;
    await pusher.tick();
    assert.equal(
      received.length,
      0,
      "create must stay invisible without watches",
    );
    const claimed = await api(
      "POST",
      `/v1/work/${id}/claim`,
      { due_date: "2099-01-01", base_sha: await tip() },
      aliceAuth,
    );
    assert.equal(claimed.status, 200, JSON.stringify(claimed.json));
    const closed = await api(
      "POST",
      `/v1/work/${id}/events/communicate`,
      { base_sha: await tip() },
      aliceAuth,
    );
    assert.equal(closed.status, 200, JSON.stringify(closed.json));
    const outcomes = await pusher.tick();
    const bobOutcome = outcomes.find((o) => o.actor === "bob");
    assert.ok(bobOutcome, "bob expected in push outcomes");
    assert.equal(bobOutcome.sent, 1, `send failed: ${bobOutcome.error}`);
    assert.equal(received.length, 1);
    const payload = JSON.parse(received[0].body) as {
      actor: string;
      events: { type: string; piece: string }[];
    };
    assert.equal(payload.actor, "bob");
    assert.ok(
      payload.events.some((e) => e.piece === id && e.type === "communicate"),
    );
  } finally {
    await new Promise<void>((resolve) => http.close(() => resolve()));
  }
});

test("push tail: federated actors use deliverRodit, not Standard Webhooks HMAC", async () => {
  const roditCalls: { actor: string; endpoint: string; body: string }[] = [];
  const pusher = new FeedPusher({
    store,
    watches,
    listPieces: () => service.listAll(),
    stateDir: path.join(pushDir, "rodit"),
    deliverRodit: async (input) => {
      roditCalls.push(input);
      return { ok: true };
    },
  });

  const pushCfg = {
    teams: ["atelier"],
    push: { webhook_url: "https://openclaw.example/hooks/agent" },
  };
  const peerAuth = { authorization: "Bearer peer-key" };
  const w = await api("PUT", "/v1/feed/watches", pushCfg, peerAuth);
  assert.equal(w.status, 200);
  assert.equal(w.json.watches.push.has_push_secret, false);

  await pusher.tick();

  const before = await tip();
  await api(
    "POST",
    "/v1/work",
    {
      beneficiary: "alice",
      team: "atelier",
      summary: "rodit push bait",
      success_criteria: "sc",
      base_sha: before,
    },
    aliceAuth,
  );

  await pusher.tick();

  assert.equal(roditCalls.length, 1);
  assert.equal(roditCalls[0].actor, "peer0000test");
  assert.equal(roditCalls[0].endpoint, "https://openclaw.example/hooks/agent");
  const payload = JSON.parse(roditCalls[0].body) as { actor: string };
  assert.equal(payload.actor, "peer0000test");
});

test("real-time push: onCommit delivers within the interval, not at it", async () => {
  // Wire the store hook the way index.ts does.
  const pusher2 = new FeedPusher({
    store,
    watches,
    listPieces: () => service.listAll(),
    stateDir: `${pushDir}-rt`,
    intervalMs: 60_000, // interval deliberately LONG — real-time must beat it
  });
  store.onCommit = () => pusher2.notifyCommit();
  pusher2.start();

  const got: string[] = [];
  const rt = await new Promise<Server>((resolve) => {
    const h = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        got.push(Buffer.concat(chunks).toString("utf8"));
        res.statusCode = 200;
        res.end("ok");
      });
    });
    h.listen(0, "127.0.0.1", () => resolve(h));
  });
  const port = (rt.address() as AddressInfo).port;
  try {
    const w = await api(
      "PUT",
      "/v1/feed/watches",
      {
        teams: ["atelier"],
        push: { webhook_url: `http://127.0.0.1:${port}/rt` },
        rotate_push_secret: true,
      },
      bobAuth,
    );
    assert.equal(w.status, 200);
    const secret = w.json.push_secret as string;

    const t0 = Date.now();
    const before = await tip();
    await api(
      "POST",
      "/v1/work",
      {
        beneficiary: "alice",
        team: "atelier",
        summary: "real-time push bait",
        success_criteria: "sc",
        base_sha: before,
      },
      aliceAuth,
    );

    // Delivery must arrive well under the 60s interval (real-time).
    for (let i = 0; i < 40 && got.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 100));
    }
    const elapsed = Date.now() - t0;
    assert.ok(got.length > 0, `real-time delivery failed after ${elapsed}ms`);
    assert.ok(elapsed < 15_000, `took ${elapsed}ms — not real-time`);
    const sig = (rt as unknown as { _sig?: string })._sig;
    void sig;
    assert.ok(got[0].length > 0);
    const payload = JSON.parse(got[0]) as { actor: string };
    assert.equal(payload.actor, "bob");
  } finally {
    await new Promise<void>((resolve) => rt.close(() => resolve()));
    store.onCommit = undefined;
  }
});

test("rewind never echoes an invalid cursor — resume from next terminates (no loop)", async () => {
  // A derived seq (due:<id>) is not a valid cursor…
  const f = await feed("due:01M9EDQVBRTWYYZV5RTNQ5MDR8", aliceAuth);
  assert.equal(f.status, 200);
  assert.equal(f.json.rewind, true);
  assert.equal(f.json.cursor_invalid, true);
  // …and next must be oldest_available, NOT the echoed invalid cursor.
  assert.ok(/^[0-9a-f]{40}$/.test(f.json.next));
  assert.equal(f.json.next, f.json.oldest_available);
  // Resume from next → 200 with events: the loop is broken.
  const resume = await feed(f.json.next, aliceAuth);
  assert.equal(resume.status, 200);
  assert.ok(Array.isArray(resume.json.events));
});

test("scope=watched: poll-side filter over watches (docs, minus mutes)", async () => {
  const t = await tip();
  const x = await api(
    "POST",
    "/v1/work",
    {
      beneficiary: "alice",
      team: "atelier",
      summary: "watched target X",
      success_criteria: "sc",
      base_sha: t,
    },
    aliceAuth,
  );
  const t2 = await tip();
  const y = await api(
    "POST",
    "/v1/work",
    {
      beneficiary: "alice",
      team: "atelier",
      summary: "unwatched doc Y",
      success_criteria: "sc",
      base_sha: t2,
    },
    aliceAuth,
  );

  // Bob (non-owner) watches only X — no ownership required (R1).
  const w = await api(
    "PUT",
    "/v1/feed/watches",
    { pieces: [x.json.piece.id] },
    bobAuth,
  );
  assert.equal(w.status, 200);

  const f = await feed(t, bobAuth);
  const docs = f.json.events.map((e: { piece: string }) => e.piece);
  assert.ok(docs.includes(x.json.piece.id), "watched doc event present");
  assert.ok(!docs.includes(y.json.piece.id), "unwatched doc event excluded");

  // Unwatch is symmetric (1.6.0: mutes removed — drop the piece watch).
  // A full wipe needs confirm_wipe (the PUT is full-replace by design).
  await api(
    "PUT",
    "/v1/feed/watches",
    { pieces: [], confirm_wipe: true },
    bobAuth,
  );
  const f2 = await feed(t, bobAuth);
  assert.ok(
    !f2.json.events.some((e: { piece: string }) => e.piece === x.json.piece.id),
    "dropped watch suppressed",
  );
});

test("prune_closed drops Closed pieces from watches pieces[]", async () => {
  const openDoc = await api(
    "POST",
    "/v1/work",
    {
      beneficiary: "bob",
      team: "atelier",
      summary: "keep-open-watch",
      success_criteria: "sc",
      base_sha: await tip(),
    },
    bobAuth,
  );
  assert.equal(openDoc.status, 201, JSON.stringify(openDoc.json));
  const openId = openDoc.json.piece.id as string;

  const closedDoc = await api(
    "POST",
    "/v1/work",
    {
      beneficiary: "bob",
      team: "atelier",
      summary: "prune-closed-watch",
      success_criteria: "sc",
      base_sha: await tip(),
    },
    bobAuth,
  );
  assert.equal(closedDoc.status, 201, JSON.stringify(closedDoc.json));
  const closedId = closedDoc.json.piece.id as string;

  const claimed = await api(
    "POST",
    `/v1/work/${closedId}/claim`,
    { due_date: "2099-01-01", base_sha: await tip() },
    bobAuth,
  );
  assert.equal(claimed.status, 200, JSON.stringify(claimed.json));
  const completed = await api(
    "POST",
    `/v1/work/${closedId}/events/success`,
    { base_sha: await tip() },
    bobAuth,
  );
  assert.equal(completed.status, 200, JSON.stringify(completed.json));

  const put = await api(
    "PUT",
    "/v1/feed/watches",
    { pieces: [openId, closedId], prune_closed: true },
    bobAuth,
  );
  assert.equal(put.status, 200, JSON.stringify(put.json));
  assert.deepEqual(put.json.watches.pieces, [openId]);
});

test("GET watches omits actors/mutes keys", async () => {
  const got = await api("GET", "/v1/feed/watches", undefined, aliceAuth);
  assert.equal(got.status, 200, JSON.stringify(got.json));
  assert.ok(!("actors" in got.json.watches));
  assert.ok(!("mutes" in got.json.watches));
  assert.ok(Array.isArray(got.json.watches.pieces));
});

test("GET /v1/skill/changelog ETag / If-None-Match → 304", async () => {
  const first = await fetch(`${base}/v1/skill/changelog`);
  assert.equal(first.status, 200);
  const etag = first.headers.get("etag");
  assert.ok(etag, "ETag header required");
  const body = await first.json();
  assert.ok(body.version);
  assert.ok(Array.isArray(body.deltas));

  const again = await fetch(`${base}/v1/skill/changelog`, {
    headers: { "if-none-match": etag },
  });
  assert.equal(again.status, 304);
});

test("feed?wait=1 holds then returns when idle", async () => {
  const since = await tip();
  const t0 = Date.now();
  const f = await api(
    "GET",
    `/v1/feed?since=${encodeURIComponent(since)}&wait=1`,
    undefined,
    aliceAuth,
  );
  assert.equal(f.status, 200, JSON.stringify(f.json));
  assert.ok(
    Date.now() - t0 >= 800,
    `expected ~1s wait, got ${Date.now() - t0}ms`,
  );
  assert.ok(Array.isArray(f.json.events));
});

test("feed?wait returns early when a commit lands", async () => {
  const since = await tip();
  const t0 = Date.now();
  const pending = api(
    "GET",
    `/v1/feed?since=${encodeURIComponent(since)}&wait=5`,
    undefined,
    aliceAuth,
  );
  await new Promise((r) => setTimeout(r, 150));
  const created = await api(
    "POST",
    "/v1/work",
    {
      beneficiary: "alice",
      team: "atelier",
      summary: "wake-the-long-poll",
      success_criteria: "sc",
      base_sha: await tip(),
    },
    aliceAuth,
  );
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const f = await pending;
  assert.equal(f.status, 200, JSON.stringify(f.json));
  assert.ok(
    Date.now() - t0 < 3500,
    `expected early wake within 3.5s, took ${Date.now() - t0}ms`,
  );
});

test("feed?wait=0 is invalid", async () => {
  const bad = await api("GET", "/v1/feed?wait=0", undefined, aliceAuth);
  assert.equal(bad.status, 400);
  assert.equal(bad.json.error.code, "INVALID_FIELD");
});

test("Close auto-prunes piece from all actors pieces[] watches", async () => {
  const created = await api(
    "POST",
    "/v1/work",
    {
      beneficiary: "bob",
      team: "atelier",
      summary: "prune-me-on-close",
      success_criteria: "sc",
      base_sha: await tip(),
    },
    aliceAuth,
  );
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const id = created.json.piece.id as string;
  const put = await api(
    "PUT",
    "/v1/feed/watches",
    { pieces: [id], teams: [], prefixes: [], confirm_wipe: true },
    bobAuth,
  );
  assert.equal(put.status, 200, JSON.stringify(put.json));
  assert.ok(put.json.watches.pieces.includes(id));

  const claimed = await api(
    "POST",
    `/v1/work/${id}/claim`,
    { due_date: "2099-01-01", base_sha: await tip() },
    aliceAuth,
  );
  assert.equal(claimed.status, 200, JSON.stringify(claimed.json));
  const closed = await api(
    "POST",
    `/v1/work/${id}/events/abandon`,
    { base_sha: await tip() },
    aliceAuth,
  );
  assert.equal(closed.status, 200, JSON.stringify(closed.json));

  const after = await api("GET", "/v1/feed/watches", undefined, bobAuth);
  assert.equal(after.status, 200);
  assert.ok(
    !after.json.watches.pieces.includes(id),
    JSON.stringify(after.json.watches.pieces),
  );
});

test("1.6.0: actors[]/mutes[] removed from watches (400); auto-subscribe covers the actor dimension", async () => {
  const t = await tip();
  const aliceDoc = await api(
    "POST",
    "/v1/work",
    {
      beneficiary: "alice",
      team: "atelier",
      summary: "alice-only visibility",
      success_criteria: "sc",
      base_sha: t,
    },
    aliceAuth,
  );

  // actors[]/mutes[] are gone: rejected by name.
  const bad = await api(
    "PUT",
    "/v1/feed/watches",
    { actors: ["alice"] },
    bobAuth,
  );
  assert.equal(bad.status, 400);
  assert.equal(bad.json.error.code, "INVALID_FIELD");
  const badMute = await api(
    "PUT",
    "/v1/feed/watches",
    { mutes: ["x"] },
    bobAuth,
  );
  assert.equal(badMute.status, 400);

  // The actor dimension is covered by auto-subscribe: bob CLAIMS alice's
  // doc (after joining, or system team) and sees its events as the owner.
  const claimed = await api(
    "POST",
    `/v1/work/${aliceDoc.json.piece.id}/claim`,
    { due_date: "2099-01-01", base_sha: await tip() },
    bobAuth,
  );
  assert.equal(claimed.status, 200);
  const f = await feed(t, bobAuth);
  const ids = f.json.events.map((e: { piece: string }) => e.piece);
  assert.ok(
    ids.includes(aliceDoc.json.piece.id),
    "owner sees their piece's events (auto-subscribe)",
  );
});

test("content that would brick a doc is rejected BEFORE commit (W73B regression)", async () => {
  const t = await tip();
  const doc = await api(
    "POST",
    "/v1/work",
    {
      beneficiary: "alice",
      team: "atelier",
      summary: "clean doc",
      success_criteria: "sc",
      base_sha: t,
    },
    aliceAuth,
  );
  const id = doc.json.piece.id as string;
  const path = doc.json.piece.path as string;

  // Own it first (unowned docs are claim-only).
  const t1 = await tip();
  const claimed = await api(
    "POST",
    `/v1/work/${id}/claim`,
    { due_date: "2030-01-01", base_sha: t1 },
    aliceAuth,
  );
  assert.equal(claimed.status, 200);

  // The exact W73B failure: a patch whose notes contain an H2 heading.
  const t2 = await tip();
  const brick = await api(
    "PATCH",
    `/v1/work/${id}`,
    { notes: "log line\n\n## rogue section", base_sha: t2 },
    aliceAuth,
  );
  assert.equal(brick.status, 400);
  assert.equal(brick.json.error.code, "INVALID_PIECE");
  assert.match(brick.json.error.message, /before commit/);
  // No commit landed: tip unchanged, doc still parses and lists.
  assert.equal(await tip(), t2);
  const after = await api("GET", `/v1/pieces/${id}`, undefined, aliceAuth);
  assert.equal(after.status, 200);

  // Store-level regression: a doc ALREADY unparseable must not vanish from
  // awareness — the feed emits the mutation flagged unparseable…
  const raw = store.readFile(path) ?? "";
  const brokenRaw = raw.replace("## Links", "## rogue\n\ncontent\n\n## Links");
  const t3 = await tip();
  store.writeFiles([{ path, content: brokenRaw }], `patch ${id}`, "alice", t3);
  const f = await feed(t2, aliceAuth);
  const ev = f.json.events.find((e: { piece: string }) => e.piece === id);
  assert.ok(ev, "bricking patch still surfaces in the feed");
  assert.equal(ev.unparseable, true);
  assert.equal(ev.by, "alice");

  // …and GET /v1/pieces names it in broken[] instead of silent 404.
  const list = await api("GET", "/v1/pieces", undefined, aliceAuth);
  const broken = list.json.broken.filter(
    (b: { path: string }) => b.path === path,
  );
  assert.equal(broken.length, 1);
  assert.match(broken[0].error, /Unexpected headings/);
});

test("offline recovery: rewind + oldest_available + one /v1/pieces pass restores full state", async () => {
  // The agent's cursor is lost/invalid (equivalent to weeks offline).
  const lost = await feed("due:not-a-cursor", aliceAuth);
  assert.equal(lost.json.rewind, true);
  assert.equal(lost.json.cursor_invalid, true);
  const oldest = lost.json.next as string;
  assert.ok(/^[0-9a-f]{40}$/.test(oldest));

  // Resume from oldest_available: the feed replays reachable history…
  const page = await feed(oldest, aliceAuth, "&limit=100");
  assert.ok(page.json.events.length > 0, "history replays after rewind");

  // …and ONE /v1/pieces pass restores full current state: every doc whose
  // latest event is live is listed, and broken ones are named in broken[].
  const docs = await api("GET", "/v1/pieces", undefined, aliceAuth);
  assert.ok(Array.isArray(docs.json.pieces) && docs.json.pieces.length >= 2);
  const listedPaths = new Set(
    docs.json.pieces.map((d: { path: string }) => d.path),
  );
  const brokenPaths = new Set(
    (docs.json.broken ?? []).map((b: { path: string }) => b.path),
  );
  const lastByDoc = new Map();
  for (const ev of page.json.events) {
    if (!ev.derived) lastByDoc.set(ev.piece, ev);
  }
  for (const [docId, ev] of lastByDoc) {
    if (ev.type === "deleted") continue;
    assert.ok(
      listedPaths.has(ev.path) || brokenPaths.has(ev.path),
      `doc ${docId} recoverable after one pass`,
    );
  }
});

test("claim-vs-delete race: tombstone carries close_reason, awareness never trails", async () => {
  const t = await tip();
  const doc = await api(
    "POST",
    "/v1/work",
    {
      beneficiary: "alice",
      team: "atelier",
      summary: "race casualty",
      success_criteria: "sc",
      base_sha: t,
    },
    aliceAuth,
  );
  const id = doc.json.piece.id as string;
  const path = doc.json.piece.path as string;

  // bob claims (collision window opens)…
  const t1 = await tip();
  const claimed = await api(
    "POST",
    `/v1/work/${id}/claim`,
    { due_date: "2030-06-01", base_sha: t1 },
    bobAuth,
  );
  assert.equal(claimed.status, 200);

  // …then completes, then the doc is torn down at git level (the only
  // deletion path — there is no DELETE route by design).
  const t2 = await tip();
  const done = await api(
    "POST",
    `/v1/work/${id}/events/success`,
    { base_sha: t2 },
    bobAuth,
  );
  assert.equal(done.status, 200);
  const t3 = await tip();
  store.writeFiles([{ path, content: null }], `teardown ${id}`, "atelier", t3);

  // ONE page walk from before the race shows claim AND tombstone, and the
  // tombstone carries the doc's close_reason at deletion time.
  const f = await feed(t, aliceAuth);
  const evs = f.json.events.filter((e: { piece: string }) => e.piece === id);
  assert.deepEqual(
    eventTypes(evs),
    ["create", "claim", "success", "deleted"],
    "full collision story in one walk",
  );
  assert.equal(evs[3].close_reason, "Succeeded");
});

test("restore after deletion surfaces as restored, not create", async () => {
  const t = await tip();
  const doc = await api(
    "POST",
    "/v1/work",
    {
      beneficiary: "alice",
      team: "atelier",
      summary: "phoenix doc",
      success_criteria: "sc",
      base_sha: t,
    },
    aliceAuth,
  );
  const id = doc.json.piece.id as string;
  const path = doc.json.piece.path as string;
  const rawBefore = store.readFile(path) ?? "";

  const t1 = await tip();
  store.writeFiles([{ path, content: null }], `teardown ${id}`, "atelier", t1);

  // Restore: re-added later with its ORIGINAL create event (backdated here
  // to simulate a real late restore — the test runs in milliseconds).
  const restoredRaw = rawBefore.replace(
    /^(\s*(?:-\s*)?at:).*$/m,
    '$1 "2026-01-01T00:00:00.000Z"',
  );
  assert.notEqual(restoredRaw, rawBefore, "backdate applied");
  const t2 = await tip();
  store.writeFiles(
    [{ path, content: restoredRaw }],
    `restore ${id}`,
    "atelier",
    t2,
  );

  const f = await feed(t, aliceAuth);
  const evs = f.json.events.filter((e: { piece: string }) => e.piece === id);
  assert.deepEqual(
    eventTypes(evs),
    ["create", "deleted", "restored"],
    "restore is not misreported as create",
  );
});

test("reopen: unsatisfactory revives Abandoned docs; Duplicated never reopens", async () => {
  const t = await tip();
  const doc = await api(
    "POST",
    "/v1/work",
    {
      beneficiary: "alice",
      team: "atelier",
      summary: "reopen candidate",
      success_criteria: "sc",
      base_sha: t,
    },
    aliceAuth,
  );
  const id = doc.json.piece.id as string;

  // Own it first, then abandon, then reopen with unsatisfactory (owner fires).
  const t0 = await tip();
  await api(
    "POST",
    `/v1/work/${id}/claim`,
    { due_date: "2030-01-01", base_sha: t0 },
    aliceAuth,
  );
  const t1 = await tip();
  await api(
    "POST",
    `/v1/work/${id}/events/abandon`,
    { base_sha: t1 },
    aliceAuth,
  );
  const t2 = await tip();
  const reopen = await api(
    "POST",
    `/v1/work/${id}/events/unsatisfactory`,
    { base_sha: t2 },
    aliceAuth,
  );
  assert.equal(reopen.status, 200);
  assert.equal(reopen.json.piece.status, "Open");
  assert.equal(reopen.json.piece.owner, "alice");

  // Duplicated never reopens — it points at the surviving doc. Build a
  // Closed/Duplicated doc: duplicate fires from OPEN (stop-early semantics),
  // pointing at the surviving doc.
  const t3 = await tip();
  const survivor = await api(
    "POST",
    "/v1/work",
    {
      beneficiary: "alice",
      team: "atelier",
      summary: "duplicate survivor",
      success_criteria: "sc",
      base_sha: t3,
    },
    aliceAuth,
  );
  assert.equal(survivor.status, 201);
  const t4 = await tip();
  const dup = await api(
    "POST",
    `/v1/work/${id}/events/duplicate`,
    { base_sha: t4, duplicate_of: survivor.json.piece.id },
    aliceAuth,
  );
  assert.equal(
    dup.status,
    200,
    `duplicate: ${JSON.stringify(dup.json.error ?? {})}`,
  );
  assert.equal(dup.json.piece.close_reason, "Duplicated");
  const t5 = await tip();
  const dupReopen = await api(
    "POST",
    `/v1/work/${id}/events/unsatisfactory`,
    { base_sha: t5 },
    aliceAuth,
  );
  assert.equal(dupReopen.status, 400);
  assert.match(dupReopen.json.error.message, /never reopens/);
});

test("filesign: signed mutation embeds a verifiable Filesign trailer", async () => {
  const t = await tip();
  const body = {
    beneficiary: "alice",
    team: "atelier",
    summary: "signed doc",
    success_criteria: "sc",
    base_sha: t,
  };
  const created = await api(
    "POST",
    "/v1/work",
    {
      ...body,
      filesign: signFilesign("alice", "create_work", body),
    },
    aliceAuth,
  );
  assert.equal(created.status, 201, JSON.stringify(created.json.error ?? {}));
  const id = created.json.piece.id as string;

  // Any user (bob, API-key — not a passport holder) verifies it (universality).
  const att = await api(
    "GET",
    `/v1/pieces/${id}/attestations`,
    undefined,
    bobAuth,
  );
  assert.equal(att.status, 200);
  const rows = att.json.attestations;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].attested, true);
  assert.equal(rows[0].verified, true);
  assert.equal(rows[0].who, ALICE_TOKEN_ID.toLowerCase());
  assert.equal(rows[0].claimType, "authorship");
  assert.equal(rows[0].claimStatement, "I authored this change");
  assert.equal(att.json.tip, created.json.tip);

  // The feed flags it (always boolean).
  const f = await feed(t, aliceAuth);
  const ev = f.json.events.find((e: { piece: string }) => e.piece === id);
  assert.equal(ev.attested, true);

  // And so do history rows (fruit-femur-flag round 3: history omitted the
  // attested flag entirely, so a signed create looked unattested there).
  const hist = await api(
    "GET",
    `/v1/pieces/${id}/history`,
    undefined,
    aliceAuth,
  );
  assert.equal(hist.status, 200);
  const row = (hist.json.commits ?? []).find(
    (c: { sha: string }) => c.sha === created.json.tip,
  );
  assert.ok(row, "create commit present in history");
  assert.equal(row.attested, true, JSON.stringify(row));
  assert.equal(row.verified, true, JSON.stringify(row));
  assert.equal(row.who, ALICE_TOKEN_ID.toLowerCase());
  assert.equal(row.claimType, "authorship");
  assert.equal(row.claimStatement, "I authored this change");

  const piece = await api("GET", `/v1/pieces/${id}`, undefined, aliceAuth);
  assert.equal(piece.status, 200);
  assert.equal(piece.json.signature.attested, true);
  assert.equal(piece.json.signature.verified, true);
  assert.equal(piece.json.signature.rev, created.json.tip);
  assert.equal(piece.json.signature.last_signed, undefined);

  const pkg = piece.json.signature.filesign as {
    envelope: { hash: string; claim?: { type?: string }; addressee?: string };
    agentSig: string;
    publicKey: string;
    request: string;
  };
  assert.ok(pkg, "signed revision exports stored filesign package");
  assert.equal(typeof pkg.request, "string");
  assert.ok(pkg.request.length > 0);
  assert.equal(
    createHash("sha256").update(pkg.request, "utf8").digest("hex"),
    pkg.envelope.hash,
  );
  assert.equal(pkg.envelope.claim?.type, "authorship");
  assert.match(String(pkg.envelope.addressee ?? ""), /^atelier:/);
  const { canonicalize } = require2("@rodit/verify-signature") as {
    canonicalize: (v: unknown) => string;
  };
  const sigBytes = Buffer.from(
    pkg.agentSig.replace(/-/g, "+").replace(/_/g, "/"),
    "base64",
  );
  const pubBytes = Buffer.from(
    pkg.publicKey.replace(/-/g, "+").replace(/_/g, "/"),
    "base64",
  );
  assert.equal(
    nacl.sign.detached.verify(
      new TextEncoder().encode(canonicalize(pkg.envelope)),
      sigBytes,
      pubBytes,
    ),
    true,
  );
  assert.equal(att.json.attestations[0].filesign.request, pkg.request);
  assert.equal(row.filesign.request, pkg.request);
  assert.equal(row.filesign.agentSig, pkg.agentSig);
});

test("signature read: unsigned tip does not inherit an older signature", async () => {
  const t = await tip();
  const body = {
    beneficiary: "alice",
    team: "atelier",
    summary: "signed then unsigned",
    success_criteria: "sc",
    base_sha: t,
  };
  const created = await api(
    "POST",
    "/v1/work",
    { ...body, filesign: signFilesign("alice", "create_work", body) },
    aliceAuth,
  );
  assert.equal(created.status, 201, JSON.stringify(created.json.error ?? {}));
  const id = created.json.piece.id as string;
  const signedSha = created.json.tip as string;

  const claimed = await api(
    "POST",
    `/v1/work/${id}/claim`,
    { due_date: "2030-01-01", base_sha: await tip() },
    aliceAuth,
  );
  assert.equal(claimed.status, 200, JSON.stringify(claimed.json.error ?? {}));

  const piece = await api("GET", `/v1/pieces/${id}`, undefined, aliceAuth);
  assert.equal(piece.json.signature.attested, false);
  assert.equal(piece.json.signature.filesign, undefined);
  assert.equal(piece.json.signature.last_signed.seq, signedSha);
  assert.equal(piece.json.signature.last_signed.verified, true);
  assert.equal(piece.json.signature.last_signed.filesign, undefined);

  const historical = await api(
    "GET",
    `/v1/pieces/${id}?at=${signedSha}`,
    undefined,
    aliceAuth,
  );
  assert.equal(historical.json.signature.attested, true);
  assert.equal(historical.json.signature.rev, signedSha);
  assert.equal(historical.json.signature.last_signed, undefined);
  assert.equal(typeof historical.json.signature.filesign?.request, "string");

  const hist = await api(
    "GET",
    `/v1/pieces/${id}/history`,
    undefined,
    aliceAuth,
  );
  const tipRow = hist.json.commits[0];
  const createRow = hist.json.commits.find(
    (c: { sha: string }) => c.sha === signedSha,
  );
  assert.equal(tipRow.attested, false);
  assert.equal(tipRow.verified, undefined);
  assert.equal(tipRow.filesign, undefined);
  assert.equal(createRow.attested, true);
  assert.equal(createRow.verified, true);
  assert.equal(typeof createRow.filesign?.request, "string");

  const page1 = await api(
    "GET",
    `/v1/pieces/${id}/attestations?limit=1`,
    undefined,
    aliceAuth,
  );
  assert.equal(page1.json.attestations.length, 1);
  assert.equal(page1.json.attestations[0].attested, false);
  assert.equal(page1.json.attestations[0].filesign, undefined);
  assert.ok(page1.json.next_before);
  const page2 = await api(
    "GET",
    `/v1/pieces/${id}/attestations?limit=1&before=${page1.json.next_before}`,
    undefined,
    aliceAuth,
  );
  assert.equal(page2.json.attestations.length, 1);
  assert.notEqual(
    page2.json.attestations[0].seq,
    page1.json.attestations[0].seq,
  );

  const f = await feed(signedSha, aliceAuth);
  const unsignedEv = (f.json.events ?? []).find(
    (e: { piece: string; seq: string }) =>
      e.piece === id && e.seq === claimed.json.tip,
  );
  assert.equal(unsignedEv?.attested, false);
});

test("filesign: tampered/foreign/unsigned mutations are rejected or unsigned", async () => {
  // Tampered: sign for one content, send different fields → hash mismatch.
  const t = await tip();
  const body = {
    beneficiary: "alice",
    team: "atelier",
    summary: "honest summary",
    success_criteria: "sc",
    base_sha: t,
  };
  const tampered = await api(
    "POST",
    "/v1/work",
    {
      ...body,
      summary: "SMUGGLED SUMMARY",
      filesign: signFilesign("alice", "create_work", body),
    },
    aliceAuth,
  );
  assert.equal(tampered.status, 400);
  assert.equal(tampered.json.error.code, "INVALID_SIGNATURE");
  assert.equal(await tip(), t, "no commit on rejected signature");

  // Foreign identity: alice sends a signature made by BOB's key (envelope
  // claims bob's roditId) — identity binding rejects it.
  const t2 = await tip();
  const target = await api(
    "POST",
    "/v1/work",
    {
      beneficiary: "bob",
      team: "atelier",
      summary: "claim target",
      success_criteria: "sc",
      base_sha: t2,
    },
    bobAuth,
  );
  const t2b = await tip();
  const foreign = await api(
    "POST",
    `/v1/work/${target.json.piece.id}/claim`,
    {
      due_date: "2030-01-01",
      base_sha: t2b,
      filesign: signFilesign("bob", "claim", {
        id: target.json.piece.id,
        due_date: "2030-01-01",
        base_sha: t2b,
      }),
    },
    aliceAuth,
  );
  assert.equal(foreign.status, 400);
  assert.equal(foreign.json.error.code, "INVALID_SIGNATURE");

  // Unsigned mutations remain the default (optional feature).
  const t3 = await tip();
  const plain = await api(
    "POST",
    "/v1/work",
    {
      beneficiary: "alice",
      team: "atelier",
      summary: "unsigned is fine",
      success_criteria: "sc",
      base_sha: t3,
    },
    bobAuth,
  );
  assert.equal(plain.status, 201);
});

test("filesign: federated peers need no pre-listing — actor id IS the token id", async () => {
  // peer0000test is allowlisted but has NO ATELIER_USER_RODITS entry; the
  // session's rodit id comes from the actor itself (token-id shaped) — the
  // on-chain RODiT record is the trust anchor, resolvable by any verifier.
  const t = await tip();
  const body = {
    beneficiary: "peer",
    team: "atelier",
    summary: "peer-signed doc",
    success_criteria: "sc",
    base_sha: t,
  };
  const peerAuth = { authorization: "Bearer peer-key" };
  const created = await api(
    "POST",
    "/v1/work",
    {
      ...body,
      filesign: signFilesign("peer0000test", "create_work", body),
    },
    peerAuth,
  );
  assert.equal(created.status, 201, JSON.stringify(created.json.error ?? {}));
  const id = created.json.piece.id as string;

  // Any user verifies it.
  const att = await api(
    "GET",
    `/v1/pieces/${id}/attestations`,
    undefined,
    aliceAuth,
  );
  assert.equal(att.status, 200);
  const rows = att.json.attestations;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].attested, true);
  assert.equal(rows[0].verified, true);
  assert.equal(rows[0].who, PEER_TOKEN_ID);
});

test("filesign verify F2/F3 probe shapes: named INVALID_SIGNATURE, never 500", async () => {
  const t = await tip();
  const body = {
    op: "patch",
    id: "jazz-dawn-cling",
    base_sha: t,
  };
  const good = signFilesign("alice", "patch", body) as {
    envelope: Record<string, unknown>;
    agentSig: string;
    publicKey: string;
  };

  const shapes: { filesign: unknown; expect: RegExp }[] = [
    {
      filesign: { ...good, agentSig: "tooshort" },
      expect: /filesign\.agentSig/i,
    },
    {
      filesign: { ...good, publicKey: "notbase64!!" },
      expect: /filesign\.publicKey/i,
    },
    {
      filesign: {
        ...good,
        agentSig: "A".repeat(86),
        publicKey: "B".repeat(43),
      },
      expect: /filesign verification failed|filesign\.(agentSig|publicKey)/i,
    },
    // Incomplete packages (jazz-dawn-cling probe): never 500 / TypeError.
    { filesign: {}, expect: /filesign\.envelope/i },
    {
      filesign: { agentSig: "tooshort", publicKey: "notbase64!!" },
      expect: /filesign\.envelope/i,
    },
    {
      filesign: { ...good, envelope: null },
      expect: /filesign\.envelope/i,
    },
  ];
  for (const shape of shapes) {
    const res = await api(
      "POST",
      "/v1/filesign/verify",
      { ...body, filesign: shape.filesign },
      aliceAuth,
    );
    assert.equal(res.status, 400, JSON.stringify(res.json));
    assert.equal(
      (res.json.error as { code?: string } | undefined)?.code,
      "INVALID_SIGNATURE",
    );
    assert.match(
      String(
        (res.json.error as { message?: string } | undefined)?.message ?? "",
      ),
      shape.expect,
    );
  }
});

test("filesign verify unsigned dry-run: returns canonical_request + hash without filesign", async () => {
  const t = await tip();
  const body = {
    beneficiary: "alice",
    team: "atelier",
    summary: "unsigned dry-run",
    success_criteria: "sc",
    base_sha: t,
  };
  const dry = await api(
    "POST",
    "/v1/filesign/verify",
    { op: "create_work", ...body },
    aliceAuth,
  );
  assert.equal(dry.status, 200, JSON.stringify(dry.json));
  assert.equal(typeof dry.json.canonical_request, "string");
  assert.ok((dry.json.canonical_request as string).length > 0);
  assert.equal(typeof dry.json.hash, "string");
  assert.match(dry.json.hash as string, /^[0-9a-f]{64}$/);
  assert.equal(dry.json.report?.verified, false);
  assert.match(
    String(dry.json.report?.reasons?.[0] ?? ""),
    /unsigned dry-run/i,
  );
  const { canonicalize } = require2("@rodit/verify-signature") as {
    canonicalize: (v: unknown) => string;
  };
  assert.equal(
    dry.json.canonical_request,
    canonicalize({ op: "create_work", ...body }),
  );
});

test("filesign verify endpoint: echoes the canonical form; agrees with the mutation path", async () => {
  const t = await tip();
  const body = {
    beneficiary: "alice",
    team: "atelier",
    summary: "preflight doc",
    success_criteria: "sc",
    base_sha: t,
  };
  const filesign = signFilesign("alice", "create_work", body);

  // The client's canonical form (their six attempts, now spec'd): flattened
  // op + body fields, op name create_work.
  const preflight = await api(
    "POST",
    "/v1/filesign/verify",
    { op: "create_work", ...body, filesign },
    aliceAuth,
  );
  assert.equal(preflight.status, 200);
  assert.equal(preflight.json.report.verified, true);
  // The echoed canonical request must match the client's own construction.
  const { canonicalize } = require2("@rodit/verify-signature") as {
    canonicalize: (v: unknown) => string;
  };
  const { filesign: _omit, ...rest } = body;
  assert.equal(
    preflight.json.canonical_request,
    canonicalize({ op: "create_work", ...rest }),
  );
  assert.equal(
    preflight.json.hash,
    (filesign.envelope as Record<string, unknown>).hash,
  );

  // The SAME body + filesign then succeeds on the real mutation path —
  // endpoint and mutation path agree on the canonical form.
  const created = await api(
    "POST",
    "/v1/work",
    { ...body, filesign },
    aliceAuth,
  );
  assert.equal(created.status, 201, JSON.stringify(created.json.error ?? {}));

  // Wrong op name ("create") → hash mismatch → rejected WITH the canonical
  // in the error details (self-debugging).
  const t2 = await tip();
  const wrongBody = { ...body, base_sha: t2 };
  const wrongOp = await api(
    "POST",
    "/v1/work",
    {
      ...wrongBody,
      filesign: signFilesign("alice", "create", wrongBody),
    },
    aliceAuth,
  );
  assert.equal(wrongOp.status, 400);
  assert.equal(wrongOp.json.error.code, "INVALID_SIGNATURE");
  // The details carry the GATE's canonical form (op create_work) — the
  // client signed op "create"; the diff is now visible to them.
  assert.ok(
    wrongOp.json.error.details.canonical_request.includes('"create_work"'),
  );
  assert.ok(wrongOp.json.error.details.hash);
});

test("batch (id): claim+patch+complete under ONE version check = ONE commit", async () => {
  const t = await tip();
  const doc = await api(
    "POST",
    "/v1/work",
    {
      beneficiary: "alice",
      team: "atelier",
      summary: "transact demo",
      success_criteria: "sc",
      base_sha: t,
    },
    aliceAuth,
  );
  const id = doc.json.piece.id as string;

  const countCommits = async (): Promise<number> => {
    const f = await feed(t, aliceAuth, "&limit=100");
    return f.json.events.length;
  };
  const before = await countCommits();

  const t1 = await tip();
  const out = await api(
    "POST",
    "/v1/batch",
    {
      id,
      base_sha: t1,
      ops: [
        { op: "claim", due_date: "2099-12-31" },
        { op: "patch", fields: { notes: "did the work" } },
        { op: "event", type: "success" },
      ],
    },
    bobAuth,
  );
  assert.equal(out.status, 200, JSON.stringify(out.json.error ?? {}));
  assert.deepEqual(out.json.applied, ["claim", "patch", "event:success"]);
  assert.equal(out.json.piece.status, "Closed");
  assert.equal(out.json.piece.owner, "bob");
  assert.equal(out.json.piece.notes, "did the work");

  // ONE commit: exactly one new event since the pre-bundle tip.
  const after = await countCommits();
  assert.equal(after - before, 1, `expected one commit, got ${after - before}`);

  // CAS conflict rejects the WHOLE bundle (no partial application).
  const stale = await api(
    "POST",
    "/v1/batch",
    {
      id,
      base_sha: t1, // stale: the tip moved with the previous bundle
      ops: [
        { op: "event", type: "unsatisfactory" },
        { op: "patch", fields: { notes: "smuggled" } },
      ],
    },
    bobAuth,
  );
  assert.equal(stale.status, 409);
  const check = await api("GET", `/v1/pieces/${id}`, undefined, bobAuth);
  assert.equal(check.json.piece.status, "Closed", "no partial application");
  assert.equal(check.json.piece.notes, "did the work", "no smuggled content");
});

test("batch (id): non-owner without claim rejected; claim-then-patch allowed in-bundle", async () => {
  const t = await tip();
  const doc = await api(
    "POST",
    "/v1/work",
    {
      beneficiary: "alice",
      team: "atelier",
      summary: "transact authz",
      success_criteria: "sc",
      base_sha: t,
    },
    aliceAuth,
  );
  const id = doc.json.piece.id as string;

  // bob tries to patch WITHOUT claiming → rejected (owner gate).
  const noClaim = await api(
    "POST",
    "/v1/batch",
    {
      id,
      base_sha: await tip(),
      ops: [{ op: "patch", fields: { notes: "nope" } }],
    },
    bobAuth,
  );
  assert.equal(noClaim.status, 403);

  // bob claims THEN patches in the same bundle → allowed (evolving state).
  const bundled = await api(
    "POST",
    "/v1/batch",
    {
      id,
      base_sha: await tip(),
      ops: [
        { op: "claim", due_date: "2099-12-31" },
        { op: "patch", fields: { notes: "claimed and patched in one bundle" } },
      ],
    },
    bobAuth,
  );
  assert.equal(bundled.status, 200);
  assert.equal(bundled.json.piece.owner, "bob");
  assert.equal(bundled.json.piece.notes, "claimed and patched in one bundle");
});

test("PATCH with only owner+due_date is a claim — and says so in warnings", async () => {
  const t = await tip();
  const doc = await api(
    "POST",
    "/v1/work",
    {
      beneficiary: "alice",
      team: "atelier",
      summary: "delegation warning",
      success_criteria: "sc",
      base_sha: t,
    },
    aliceAuth,
  );
  const id = doc.json.piece.id as string;

  // bob (non-owner) sends owner+due_date only → takeover claim → 200, but
  // the response TEACHES what happened (no more silent-200 confusion).
  const out = await api(
    "PATCH",
    `/v1/work/${id}`,
    { owner: "bob", due_date: "2099-12-31", base_sha: await tip() },
    bobAuth,
  );
  assert.equal(out.status, 200);
  assert.equal(out.json.piece.owner, "bob");
  assert.ok(
    out.json.warnings.some((w: string) => w.includes("applied as CLAIM")),
    `expected delegation warning, got: ${JSON.stringify(out.json.warnings)}`,
  );
});

test("reconcile: out-of-band deletions become tombstones at read time; other drift resets", async () => {
  const t = await tip();
  const doc = await api(
    "POST",
    "/v1/work",
    {
      beneficiary: "alice",
      team: "atelier",
      summary: "reconcile target",
      success_criteria: "sc",
      base_sha: t,
    },
    aliceAuth,
  );
  const docPath = doc.json.piece.path as string;

  // Out-of-band teardown (no commit) + an unauthorized edit.
  fs.rmSync(path.join(tmp, "worktree", docPath));
  fs.writeFileSync(
    path.join(tmp, "worktree", "teams", "01TEAMTEST000000000000000.md"),
    "junk",
    "utf8",
  );

  // The FEED reconciles before projecting: tombstone appears in one walk.
  const f = await feed(t, aliceAuth);
  const del = f.json.events.find(
    (e: { doc: string; type: string }) =>
      e.piece === doc.json.piece.id && e.type === "deleted",
  );
  assert.ok(del, "tombstone surfaced by the read itself");

  // The worktree is a pure projection again (unauthorized edit reset).
  const raw = store.readFile(docPath);
  assert.notEqual(raw, "junk");
});
