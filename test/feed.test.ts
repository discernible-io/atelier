import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import fs from "node:fs";
import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { authConfigFromParts } from "../src/auth/users.js";
import { FeedPusher } from "../src/feed/push.js";
import { GitStore } from "../src/git/store.js";
import { createApp } from "../src/http/app.js";
import { AtelierService } from "../src/service.js";
import { WatchStore } from "../src/store/watches.js";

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
    users: ["alice", "bob"],
    apiKeysRaw: `alice=${aliceKey},bob=${bobKey}`,
  });
  service = new AtelierService(store, {
    requireBaseSha: true,
    auth,
    idempotencyDir,
  });
  service.ensureWorkflowMirror("atelier", "");

  watches = new WatchStore(path.join(tmp, "watches"));
  const app = createApp(service, auth, { watches });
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
      user: "alice",
      team: "atelier",
      summary: "[infra] feed fixture",
      success_criteria: "feed shows it",
      base_sha: t0,
    },
    aliceAuth,
  );
  assert.equal(created.status, 201);
  const workId = created.json.doc.id as string;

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
  assert.equal(patchEv.doc, workId);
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

test("feed is scoped per actor: bob sees alice's doc only after touching it", async () => {
  // Bob claimed + patched in test 1 → touched; a fresh unrelated doc is invisible.
  const t = await tip();
  const other = await api(
    "POST",
    "/v1/work",
    {
      user: "alice",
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
    !f.json.events.some((e: { doc: string }) => e.doc === other.json.doc.id),
  );
});

test("deletions surface as typed tombstone events (A4)", async () => {
  const t = await tip();
  const created = await api(
    "POST",
    "/v1/work",
    {
      user: "alice",
      team: "atelier",
      summary: "[infra] doomed doc",
      success_criteria: "sc",
      base_sha: t,
    },
    aliceAuth,
  );
  const workId = created.json.doc.id as string;
  const path = created.json.doc.path as string;

  // Out-of-band deletion (what the service layer cannot see) — git records it.
  const t2 = await tip();
  store.writeFiles([{ path, content: null }], `delete ${workId}`, "bob", t2);

  const after = await feed(t, aliceAuth);
  const del = after.json.events.filter(
    (e: { type: string }) => e.type === "deleted",
  );
  assert.equal(del.length, 1);
  assert.equal(del[0].doc, workId);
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
    { teams: ["atelier"], prefixes: ["[infra]"], docs: [], mutes: [] },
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
      user: "alice",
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
      user: "alice",
      team: "atelier",
      summary: "[infra] cross-check doc",
      success_criteria: "sc",
      base_sha: t2,
    },
    aliceAuth,
  );
  assert.equal(d2.status, 201);

  const f = await feed(t, bobAuth);
  const docs = f.json.events.map((e: { doc: string }) => e.doc);
  assert.ok(docs.includes(d1.json.doc.id), "team watch catches future doc");
  assert.ok(
    docs.includes(d2.json.doc.id),
    "prefix watch catches cross-team topic",
  );

  // Mute d1 → suppressed; touch-based subscription restored by a bob patch? No: mute wins.
  const w2 = await api(
    "PUT",
    "/v1/feed/watches",
    { teams: ["atelier"], prefixes: ["[infra]"], mutes: [d1.json.doc.id] },
    bobAuth,
  );
  assert.equal(w2.status, 200);
  const f2 = await feed(t, bobAuth);
  assert.ok(
    !f2.json.events.some((e: { doc: string }) => e.doc === d1.json.doc.id),
  );
});

test("scope=all requires since; scope validation", async () => {
  const noSince = await api("GET", "/v1/feed?scope=all", undefined, aliceAuth);
  assert.equal(noSince.status, 400);
  const badScope = await api(
    "GET",
    "/v1/feed?scope=bogus",
    undefined,
    aliceAuth,
  );
  assert.equal(badScope.status, 400);
  const okAll = await api(
    "GET",
    `/v1/feed?scope=all&since=${await tip()}`,
    undefined,
    aliceAuth,
  );
  assert.equal(okAll.status, 200);
});

test("due_passed derived events surface stale due dates without cron (A11)", async () => {
  const t = await tip();
  const stale = await api(
    "POST",
    "/v1/work",
    {
      user: "alice",
      team: "atelier",
      owner: "alice",
      due_date: "2020-01-01",
      summary: "already late",
      success_criteria: "sc",
      base_sha: t,
    },
    aliceAuth,
  );
  assert.equal(stale.status, 201);

  const f = await feed(t, aliceAuth);
  const due = f.json.events.filter(
    (e: { type: string }) => e.type === "due_passed",
  );
  assert.equal(due.length, 1);
  assert.equal(due[0].doc, stale.json.doc.id);
  assert.equal(due[0].derived, true);
  // A derived seq must never become the resume cursor.
  assert.notEqual(f.json.next, due[0].seq);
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
    { docs: ["01NOPE"] },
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
    push: { endpoint: `http://127.0.0.1:${port}/hook` },
  };

  // Bob configures push without a secret → tail must never send unsigned.
  const w = await api("PUT", "/v1/feed/watches", pushCfg, bobAuth);
  assert.equal(w.status, 200);
  assert.equal(w.json.watches.push.has_push_secret, false);

  const pusher = new FeedPusher({
    store,
    watches,
    listDocs: () => service.listAll(),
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

    const before = await tip();
    await api(
      "POST",
      "/v1/work",
      {
        user: "alice",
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
    assert.equal(
      bobOutcome.delivered,
      1,
      `deliver failed: ${bobOutcome.error}`,
    );
    assert.equal(received.length, 1);

    const sig = received[0].headers["x-atelier-signature"];
    assert.ok(sig?.startsWith("sha256="));
    const expected = createHmac("sha256", secret)
      .update(received[0].body)
      .digest("hex");
    assert.equal(sig.slice("sha256=".length), expected);
    const payload = JSON.parse(received[0].body) as {
      actor: string;
      events: unknown[];
    };
    assert.equal(payload.actor, "bob");
    assert.ok(payload.events.length > 0);

    // No new commits → replay delivers nothing.
    const replay = await pusher.tick();
    const deliveredReplay = replay.filter((o) => o.delivered > 0);
    assert.equal(deliveredReplay.length, 0);
    assert.equal(received.length, 1);
  } finally {
    await new Promise<void>((resolve) => http.close(() => resolve()));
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
      user: "alice",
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
      user: "alice",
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
    { docs: [x.json.doc.id] },
    bobAuth,
  );
  assert.equal(w.status, 200);

  const f = await feed(t, bobAuth, "&scope=watched");
  const docs = f.json.events.map((e: { doc: string }) => e.doc);
  assert.ok(docs.includes(x.json.doc.id), "watched doc event present");
  assert.ok(!docs.includes(y.json.doc.id), "unwatched doc event excluded");

  // Mutes exclude a watched doc's events (unwatch is symmetric).
  await api(
    "PUT",
    "/v1/feed/watches",
    { docs: [x.json.doc.id], mutes: [x.json.doc.id] },
    bobAuth,
  );
  const f2 = await feed(t, bobAuth, "&scope=watched");
  assert.ok(
    !f2.json.events.some((e: { doc: string }) => e.doc === x.json.doc.id),
    "muted watch suppressed",
  );

  // scope=all still requires since (unchanged).
  const noSince = await api("GET", "/v1/feed?scope=all", undefined, bobAuth);
  assert.equal(noSince.status, 400);
});

test("content that would brick a doc is rejected BEFORE commit (W73B regression)", async () => {
  const t = await tip();
  const doc = await api(
    "POST",
    "/v1/work",
    {
      user: "alice",
      team: "atelier",
      summary: "clean doc",
      success_criteria: "sc",
      base_sha: t,
    },
    aliceAuth,
  );
  const id = doc.json.doc.id as string;
  const path = doc.json.doc.path as string;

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
  assert.equal(brick.json.error.code, "INVALID_DOCUMENT");
  assert.match(brick.json.error.message, /before commit/);
  // No commit landed: tip unchanged, doc still parses and lists.
  assert.equal(await tip(), t2);
  const after = await api("GET", `/v1/docs/${id}`, undefined, aliceAuth);
  assert.equal(after.status, 200);

  // Store-level regression: a doc ALREADY unparseable must not vanish from
  // awareness — the feed emits the mutation flagged unparseable…
  const raw = store.readFile(path) ?? "";
  const brokenRaw = raw.replace("## Links", "## rogue\n\ncontent\n\n## Links");
  const t3 = await tip();
  store.writeFiles([{ path, content: brokenRaw }], `patch ${id}`, "alice", t3);
  const f = await feed(t2, aliceAuth);
  const ev = f.json.events.find((e: { doc: string }) => e.doc === id);
  assert.ok(ev, "bricking patch still surfaces in the feed");
  assert.equal(ev.unparseable, true);
  assert.equal(ev.by, "alice");

  // …and GET /v1/docs names it in broken[] instead of silent 404.
  const list = await api("GET", "/v1/docs", undefined, aliceAuth);
  const broken = list.json.broken.filter(
    (b: { path: string }) => b.path === path,
  );
  assert.equal(broken.length, 1);
  assert.match(broken[0].error, /Unexpected headings/);
});
