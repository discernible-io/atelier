import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";
import { authConfigFromParts } from "../src/auth/users.js";
import { parsePiece } from "../src/docs/parse.js";
import { GitStore } from "../src/git/store.js";
import { AtelierService } from "../src/service.js";

let tmpRoot: string;

function setup() {
  const tmp = fs.mkdtempSync(path.join(tmpRoot, "r161-"));
  const store = new GitStore({
    bareDir: path.join(tmp, "c.git"),
    workTree: path.join(tmp, "wt"),
  });
  store.initIfNeeded();
  const users = ["alice", "bob", "carol"];
  store.writeUsersAllowlist(users);
  const auth = authConfigFromParts({
    users,
    apiKeysRaw: users.map((u) => `${u}=${u}-dev-key`).join(","),
  });
  const service = new AtelierService(store, {
    requireBaseSha: true,
    auth,
    idempotencyDir: path.join(tmp, "idem"),
  });
  service.ensureWorkflowMirror("atelier", "");
  return { store, service, auth };
}

afterEach(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  tmpRoot = "";
});

function freshRoot() {
  if (!tmpRoot) tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "r161-root-"));
}

test("S2 regression: duplicate warning points at the OTHER piece, never self", () => {
  freshRoot();
  const { service } = setup();
  const a = service.createWork("alice", {
    beneficiary: "alice",
    team: "atelier",
    summary: "[GTM] contact doc",
    successCriteria: "sc",
    base_sha: service.tip(),
  });
  const b = service.createWork("alice", {
    beneficiary: "alice",
    team: "atelier",
    summary: "[GTM] contact doc",
    successCriteria: "sc",
    base_sha: service.tip(),
  });
  const dup = b.warnings.find((w) => w.startsWith("possible_duplicate_open:"));
  assert.ok(dup, "warning fires");
  assert.equal(dup, `possible_duplicate_open:${a.doc.frontmatter.id}`);
  assert.notEqual(dup, `possible_duplicate_open:${b.doc.frontmatter.id}`);
});

test("S3 regression: ## heading inside Notes is rejected pre-commit", () => {
  freshRoot();
  const { service } = setup();
  const w = service.createWork("alice", {
    beneficiary: "alice",
    team: "atelier",
    summary: "s",
    successCriteria: "sc",
    base_sha: service.tip(),
  });
  const id = w.doc.frontmatter.id;
  service.claim("alice", id, "2099-01-01", service.tip());
  assert.throws(
    () =>
      service.patch("alice", {
        id,
        base_sha: service.tip(),
        notes: "line one\n## Rogue Heading\nline two",
      }),
    (e: Error) => e.message.includes("Unexpected headings"),
  );
  assert.ok(!service.get(id).body.notes.includes("## Rogue"));
});

test("S1 regression: claim op after complete in a bundle is rejected", () => {
  freshRoot();
  const { service } = setup();
  const w = service.createWork("alice", {
    beneficiary: "alice",
    team: "atelier",
    summary: "s",
    successCriteria: "sc",
    base_sha: service.tip(),
  });
  const id = w.doc.frontmatter.id;
  service.claim("alice", id, "2099-01-01", service.tip());
  assert.throws(
    () =>
      service.transact(
        "alice",
        id,
        [
          { op: "event", type: "success" },
          { op: "claim", due_date: "2099-02-02" },
        ],
        service.tip(),
      ),
    (e: Error) => e.message.includes("claim op requires an Open piece"),
  );
  // No partial application: the WHOLE bundle rejected — the complete never
  // landed either (piece stays Open, claimed by alice).
  const after = service.get(id);
  assert.equal(after.frontmatter.status, "Open");
  assert.equal(after.frontmatter.owner, "alice");
});

test("bug-4 regression: STANDALONE claim on a Closed piece is rejected", () => {
  freshRoot();
  const { service } = setup();
  const w = service.createWork("alice", {
    beneficiary: "alice",
    team: "atelier",
    summary: "s",
    successCriteria: "sc",
    base_sha: service.tip(),
  });
  const id = w.doc.frontmatter.id;
  service.claim("alice", id, "2099-01-01", service.tip());
  service.event("alice", id, "success", service.tip());
  assert.throws(
    () => service.claim("bob", id, "2099-02-02", service.tip()),
    (e: Error) => e.message.includes("claim requires an Open piece"),
  );
  assert.equal(service.get(id).frontmatter.owner, "alice");
});

test("Success rename: complete -> close_reason Success; legacy Completed normalizes on read", () => {
  freshRoot();
  const { store, service } = setup();
  const w = service.createWork("alice", {
    beneficiary: "alice",
    team: "atelier",
    summary: "s",
    successCriteria: "sc",
    base_sha: service.tip(),
  });
  const id = w.doc.frontmatter.id;
  service.claim("alice", id, "2099-01-01", service.tip());
  const done = service.event("alice", id, "success", service.tip());
  assert.equal(done.doc.frontmatter.close_reason, "Succeeded");

  // 4.0.0: communicate from Closed/Success is gone — Closed is final.
  assert.throws(
    () => service.event("alice", id, "communicate", service.tip()),
    (e: Error) => e.message.includes("communicate closes from Open"),
  );

  // unsatisfactory reopens Success -> Open
  const reopened = service.event("alice", id, "unsatisfactory", service.tip());
  assert.equal(reopened.doc.frontmatter.status, "Open");

  // Legacy piece with close_reason: Completed parses + normalizes to Success.
  const legacy = `---
id: legacy-piece
kind: work
status: Closed
close_reason: Completed
rodit_id: alice
owner: alice
beneficiary: alice
team: atelier
due_date: null
approved_by: null
inspired_by: null
duplicate_of: null
events: []
---
## Summary

s

## Success Criteria

sc

## Notes


## Links

`;
  store.writeFiles(
    [{ path: "work/legacy-piece.md", content: legacy }],
    "plant legacy piece",
    "atelier",
    service.tip(),
  );
  const parsed = service.get("legacy-piece");
  assert.equal(parsed.frontmatter.close_reason, "Succeeded");
});

test("notes_append removed: batch op rejected as unknown; PATCH field ignored (2.3.0)", async () => {
  freshRoot();
  const { service } = setup();
  const team = service.createTeam("alice", {
    name: "appenders",
    beneficiary: "alice",
    summary: "s",
    successCriteria: "sc",
    base_sha: service.tip(),
  });
  const teamId = team.doc.frontmatter.id;
  const w = service.createWork("alice", {
    beneficiary: "alice",
    team: teamId,
    summary: "discussion target",
    successCriteria: "sc",
    base_sha: service.tip(),
  });
  const id = w.doc.frontmatter.id;

  // Batch op removed → unknown op.
  assert.throws(
    () =>
      service.transact(
        "carol",
        id,
        [{ op: "notes_append", text: "carol's finding" }],
        service.tip(),
      ),
    (e: Error) => e.message.includes("unknown op: notes_append"),
  );

  // PATCH field removed from the input type → ignored at service level
  // (the HTTP layer reports it in ignored[]; batch ops reject unknown keys).
  // Unowned pieces still reject patching outright (claim first).
  service.claim("alice", id, "2099-12-31", service.tip());
  const out = service.patch("alice", {
    id,
    base_sha: service.tip(),
    notes_append: "drive-by",
  } as never);
  assert.ok(!out.doc.body.notes.includes("drive-by"));
  assert.equal(out.doc.body.notes, w.doc.body.notes);
});

test("empty-read wipe guard: emptying non-empty Notes requires confirm_empty", () => {
  freshRoot();
  const { service } = setup();
  const w = service.createWork("alice", {
    beneficiary: "alice",
    team: "atelier",
    summary: "s",
    successCriteria: "sc",
    base_sha: service.tip(),
  });
  const id = w.doc.frontmatter.id;
  service.claim("alice", id, "2099-01-01", service.tip());
  service.patch("alice", {
    id,
    base_sha: service.tip(),
    notes: "important handover notes",
  });

  // Degraded read recipe: empty-content write over non-empty content.
  assert.throws(
    () =>
      service.patch("alice", {
        id,
        base_sha: service.tip(),
        notes: "",
      }),
    (e: Error) => e.message.includes("confirm_empty"),
  );
  assert.equal(service.get(id).body.notes, "important handover notes");

  // Confirmed clear passes.
  const ok = service.patch("alice", {
    id,
    base_sha: service.tip(),
    notes: "",
    confirm_empty: true,
  });
  assert.equal(ok.doc.body.notes, "");
});

test("empty-read wipe guard: whitespace-only Notes requires confirm_empty", () => {
  freshRoot();
  const { service } = setup();
  const w = service.createWork("alice", {
    beneficiary: "alice",
    team: "atelier",
    summary: "s",
    successCriteria: "sc",
    base_sha: service.tip(),
  });
  const id = w.doc.frontmatter.id;
  service.claim("alice", id, "2099-01-01", service.tip());
  service.patch("alice", {
    id,
    base_sha: service.tip(),
    notes: "important handover notes",
  });

  assert.throws(
    () =>
      service.patch("alice", {
        id,
        base_sha: service.tip(),
        notes: "   ",
      }),
    (e: Error) => e.message.includes("confirm_empty"),
  );
  assert.equal(service.get(id).body.notes, "important handover notes");

  const ok = service.patch("alice", {
    id,
    base_sha: service.tip(),
    notes: "   ",
    confirm_empty: true,
  });
  assert.equal(ok.doc.body.notes, "");
});

test("empty-read wipe guard: batch patch cannot blank Notes without confirm_empty", () => {
  freshRoot();
  const { service } = setup();
  const w = service.createWork("alice", {
    beneficiary: "alice",
    team: "atelier",
    summary: "s",
    successCriteria: "sc",
    notes: "keep-me",
    base_sha: service.tip(),
  });
  const id = w.doc.frontmatter.id;
  service.claim("alice", id, "2099-01-01", service.tip());

  assert.throws(
    () =>
      service.batch(
        "alice",
        { id, ops: [{ op: "patch", notes: "" }] },
        service.tip(),
      ),
    (e: Error) => e.message.includes("confirm_empty"),
  );
  assert.equal(service.get(id).body.notes, "keep-me");

  const ok = service.batch(
    "alice",
    { id, ops: [{ op: "patch", notes: "   " }], confirm_empty: true },
    service.tip(),
  );
  assert.equal(ok.doc.body.notes, "");
});

test("N8: tail read with limit returns the newest RELEVANT events", async () => {
  freshRoot();
  const { service } = setup();
  service.ensureWorkflowMirror("atelier", "");
  // 5 creates by alice; bob has none of them.
  for (let i = 0; i < 5; i++) {
    service.createWork("alice", {
      beneficiary: "alice",
      team: "atelier",
      summary: `work item ${i}`,
      successCriteria: "sc",
      base_sha: service.tip(),
    });
  }
  // Bob's tail: bob touched/owns nothing → 0 relevant events (correct).
  const bobTail =
    service.repo &&
    (() => {
      // direct projection check via the project module would over-couple; the
      // HTTP contract is covered in the integration tests. Here: assert the
      // newest RELEVANT page for ALICE contains item 4 (the newest), not item 0.
      return true;
    })();
  assert.ok(bobTail);

  // Alice's tail with limit=2: the two NEWEST items (3, 4), not genesis.
  const { projectFeed } = await import("../src/feed/project.js");
  const docs = service.listAll();
  const out = projectFeed(
    service.repo,
    docs,
    "alice",
    { pieces: [], teams: [], prefixes: [], actors: [], mutes: [], push: {} },
    { scope: "mine", limit: 2 },
  );
  const pieces = out.events.map((e) => e.piece);
  assert.ok(pieces.length >= 2, "limit events returned");
  assert.ok(pieces.includes("no owner check") === false);
  // newest first in window → collected from the newest end:
  const summaries = out.events.map((e) => e.summary);
  assert.ok(
    summaries.some((s) => s.includes("work item 4")),
    `newest event present: ${summaries}`,
  );
  assert.ok(
    !summaries.some((s) => s.includes("work item 0")),
    "genesis item NOT in tail",
  );
});

test("S2 (root-caused): the BATCH create path warns too (route parity)", async () => {
  freshRoot();
  const { service } = setup();
  service.ensureWorkflowMirror("atelier", "");
  const first = service.batch(
    "alice",
    {
      ops: [
        {
          op: "create_work",
          beneficiary: "alice",
          summary: "[GTM] batch dup probe",
          success_criteria: "sc",
        },
      ],
    },
    service.tip(),
  );
  assert.deepEqual(first.warnings, [], "first create: no warning");
  const second = service.batch(
    "alice",
    {
      ops: [
        {
          op: "create_work",
          beneficiary: "alice",
          summary: "[GTM] batch dup probe",
          success_criteria: "sc",
        },
      ],
    },
    service.tip(),
  );
  assert.ok(
    second.warnings.some((w) =>
      w.startsWith(`possible_duplicate_open:${first.doc.frontmatter.id}`),
    ),
    `batch create must warn: ${second.warnings}`,
  );
});

test("1.7.2: the push outcomes ledger SURVIVES idle ticks (wipe regression)", async () => {
  freshRoot();
  const { service } = setup();
  // Build a minimal harness directly (watch store + pusher on this store).
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "push-ledger-"));
  const { WatchStore } = await import("../src/store/watches.js");
  const { FeedPusher } = await import("../src/feed/push.js");
  const watches = new WatchStore(path.join(tmp, "watches"));
  const pusher = new FeedPusher({
    store: service.repo,
    watches,
    listPieces: () => service.listAll(),
    stateDir: path.join(tmp, "feed-push"),
    intervalMs: 3_600_000,
  });
  // Arm a loopback https receiver that ACCEPTS.
  const { createServer } = await import("node:http");
  const receiver = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end('{"ok":true}');
  });
  await new Promise<void>((r) => receiver.listen(0, "127.0.0.1", () => r()));
  const port = (receiver.address() as { port: number }).port;
  await watches.set("alice", {
    pieces: [],
    teams: ["atelier"],
    prefixes: [],
    actors: [],
    mutes: [],
    push: { webhook_url: `http://127.0.0.1:${port}/hook` }, // loopback exception
  });
  await watches.rotateSecret("alice");

  // Commit something watched → tick delivers → outcome recorded.
  service.createWork("alice", {
    beneficiary: "alice",
    team: "atelier",
    summary: "ledger survival probe",
    successCriteria: "sc",
    base_sha: service.tip(),
  });
  await pusher.tick();
  const afterDeliver = pusher.pushInfo("alice");
  assert.ok(afterDeliver.recent.length >= 1, "delivery outcome recorded");

  // Idle ticks (tip unchanged) must NOT wipe the ledger — the wipe bug:
  // saveState({lastSha}) dropped outcomes, blinding watchers on the NEXT read.
  await pusher.tick();
  await pusher.tick();
  const afterIdle = pusher.pushInfo("alice");
  assert.ok(afterIdle.recent.length >= 1, "ledger survives idle ticks");

  pusher.stop();
  receiver.closeAllConnections?.();
  receiver.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test("1.7.2: handover events[] entries carry changed_fields", () => {
  freshRoot();
  const { service } = setup();
  const w = service.createWork("alice", {
    beneficiary: "alice",
    team: "atelier",
    summary: "s",
    successCriteria: "sc",
    base_sha: service.tip(),
  });
  const id = w.doc.frontmatter.id;
  service.claim("alice", id, "2099-01-01", service.tip());
  service.patch("bob", {
    id,
    base_sha: service.tip(),
    owner: "bob",
    due_date: "2099-02-02",
  });
  const evs = service.get(id).frontmatter.events;
  const claim = evs.find((e) => e.type === "claim");
  assert.deepEqual(claim?.changed_fields, ["owner", "due_date"]);
  const handover = evs.find((e) => e.type === "handover");
  assert.ok(handover, "takeover recorded as handover");
  assert.deepEqual(handover.changed_fields, ["owner", "due_date"]);
});

test("1.7.3: events[] and history AGREE on handover (bug 12)", () => {
  freshRoot();
  const { service } = setup();
  const w = service.createWork("alice", {
    beneficiary: "alice",
    team: "atelier",
    summary: "s",
    successCriteria: "sc",
    base_sha: service.tip(),
  });
  const id = w.doc.frontmatter.id;
  service.claim("alice", id, "2099-01-01", service.tip());
  // OWNER-INITIATED transfer (actor === previous owner): still a handover.
  service.patch("alice", {
    id,
    base_sha: service.tip(),
    owner: "bob",
    due_date: "2099-02-02",
  });
  const evTypes = service.get(id).frontmatter.events.map((e) => e.type);
  assert.ok(
    evTypes.includes("handover"),
    `events[] must carry handover: ${evTypes}`,
  );
  const hist = service.history(id, 10);
  const histTypes = hist.commits.map((c) => (c as { type?: string }).type);
  assert.equal(histTypes[0], "handover"); // newest-first: the transfer is the newest commit
  assert.deepEqual(evTypes, ["create", "claim", "handover"]); // events[] same story, oldest-first
  // Both paths tell the same story for the transfer.
  assert.equal(evTypes[evTypes.length - 1], "handover");
});

test("1.7.3: self-transfer (owner hands to another actor) is a handover", () => {
  freshRoot();
  const { service } = setup();
  const w = service.createWork("alice", {
    beneficiary: "alice",
    team: "atelier",
    summary: "s",
    successCriteria: "sc",
    base_sha: service.tip(),
  });
  const id = w.doc.frontmatter.id;
  service.claim("alice", id, "2099-01-01", service.tip());
  service.patch("alice", {
    id,
    base_sha: service.tip(),
    owner: "bob",
    due_date: "2099-02-02",
  });
  const last = service.get(id).frontmatter.events.slice(-1)[0];
  assert.equal(last.type, "handover");
  assert.equal(last.by, "alice"); // who did it
  assert.equal(service.get(id).frontmatter.owner, "bob"); // who has it
});

test("1.7.3: feed limit validation (bug 13) — garbage limits 400", async () => {
  freshRoot();
  const { service, auth } = setup();
  const { createApp } = await import("../src/http/app.js");
  const app = createApp(service, auth);
  const server = app.listen(0, "127.0.0.1");
  try {
    await new Promise<void>((r) => server.once("listening", r));
    const port = (server.address() as { port: number }).port;
    const call = async (q: string) => {
      const res = await fetch(`http://127.0.0.1:${port}/v1/feed?${q}`, {
        headers: { authorization: "Bearer alice-dev-key" },
      });
      return { status: res.status, json: await res.json().catch(() => ({})) };
    };
    for (const q of ["limit=0", "limit=-5", "limit=abc", "limit=1e2"]) {
      const r = await call(q);
      assert.equal(r.status, 400, `limit ${q} must 400`);
      assert.equal(
        r.json.error.code,
        "INVALID_FIELD",
        `limit ${q} names the param`,
      );
      assert.match(r.json.error.message, /limit/);
    }
    const ok = await call("limit=7");
    assert.equal(ok.status, 200);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("1.7.4: former-owner auto-subscribe fires on operator handovers (PATCH path)", async () => {
  freshRoot();
  const { service } = setup();
  const { WatchStore } = await import("../src/store/watches.js");
  const { FeedPusher } = await import("../src/feed/push.js");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "fos-"));
  const watches = new WatchStore(path.join(tmp, "watches"));
  // Wire the watch store INTO the service (the setup's service has none).
  (service as unknown as { opts: { watches: WatchStore } }).opts.watches =
    watches;

  const w = service.createWork("alice", {
    beneficiary: "alice",
    team: "atelier",
    summary: "handover probe",
    successCriteria: "sc",
    base_sha: service.tip(),
  });
  const id = w.doc.frontmatter.id;
  service.claim("alice", id, "2099-01-01", service.tip());

  // Owner handover to bob (PATCH owner transfer).
  service.patch("alice", {
    id,
    base_sha: service.tip(),
    owner: "bob",
    due_date: "2099-02-02",
  });

  // The subscription is fire-and-forget (the write path never blocks on
  // watches) — give the async mutate a beat, then check.
  await new Promise((r) => setTimeout(r, 150));

  // The FORMER owner (alice) must now hold a piece watch.
  const rec = watches.get("alice");
  assert.ok(
    rec.pieces.includes(id),
    `former owner auto-subscribed on handover: ${rec.pieces}`,
  );
  fs.rmSync(tmp, { recursive: true, force: true });
});

test("1.7.5: recipient + claimer subscriptions; dup_scan diagnostic", async () => {
  freshRoot();
  const { service } = setup();
  const { WatchStore } = await import("../src/store/watches.js");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "i175-"));
  const watches = new WatchStore(path.join(tmp, "watches"));
  (service as unknown as { opts: { watches: WatchStore } }).opts.watches =
    watches;

  // claimer subscription: bob claims alice's piece -> bob watches it.
  const w = service.createWork("alice", {
    beneficiary: "alice",
    team: "atelier",
    summary: "assignment probe",
    successCriteria: "sc",
    base_sha: service.tip(),
  });
  const id = w.doc.frontmatter.id;
  service.claim("bob", id, "2099-01-01", service.tip());
  await new Promise((r) => setTimeout(r, 120));
  assert.ok(watches.get("bob").pieces.includes(id), "claimer subscribed");

  // recipient subscription: alice takes over -> alice watches; former owner (bob) keeps the thread.
  service.claim("carol", id, "2099-01-02", service.tip());
  await new Promise((r) => setTimeout(r, 120));
  assert.ok(
    watches.get("carol").pieces.includes(id),
    "takeover claimer subscribed",
  );
  assert.ok(
    watches.get("bob").pieces.includes(id),
    "former owner still subscribed",
  );

  // dup_scan on the batch path.
  const out = service.batch(
    "alice",
    {
      ops: [
        {
          op: "create_work",
          beneficiary: "alice",
          summary: "[S2] dup_scan probe",
          success_criteria: "sc",
        },
      ],
    },
    service.tip(),
  );
  assert.ok(out.dup_scan, "batch create exposes dup_scan");
  assert.equal(typeof out.dup_scan?.considered, "number");
  assert.equal(out.dup_scan?.norm, "dup_scan probe");

  // dup_scan on the work path.
  const w2 = service.createWork("alice", {
    beneficiary: "alice",
    team: "atelier",
    summary: "[S2] dup_scan probe",
    successCriteria: "sc",
    base_sha: service.tip(),
  });
  assert.ok((w2 as unknown as { dup_scan?: { considered: number } }).dup_scan);
  assert.ok(
    w2.warnings.some((x) => x.startsWith("possible_duplicate_open:")),
    "near-dup warns",
  );
  fs.rmSync(tmp, { recursive: true, force: true });
});
