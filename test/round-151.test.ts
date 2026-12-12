import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";
import { authConfigFromParts } from "../src/auth/users.js";
import { GitStore } from "../src/git/store.js";
import { createApp } from "../src/http/app.js";
import { AtelierService } from "../src/service.js";

let tmpRoot: string;

async function setup() {
  const tmp = fs.mkdtempSync(path.join(tmpRoot, "b151-"));
  const store = new GitStore({
    bareDir: path.join(tmp, "canonical.git"),
    workTree: path.join(tmp, "worktree"),
  });
  store.initIfNeeded();
  const users = ["alice", "bob", "carol"];
  store.writeUsersAllowlist(users);
  const auth = authConfigFromParts({
    users,
    apiKeysRaw: users.map((u) => `${u}=${u}-dev-key`).join(","),
    breakglassKey: "test-bg-key",
  });
  const service = new AtelierService(store, {
    requireBaseSha: true,
    auth,
    idempotencyDir: path.join(tmp, "idempotency"),
  });
  const app = createApp(service, auth);
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("no addr");
  const base = `http://127.0.0.1:${addr.port}`;
  const call = async (
    method: string,
    p: string,
    body?: unknown,
    actor = "alice",
  ) => {
    const res = await fetch(`${base}${p}`, {
      method,
      headers: {
        authorization: `Bearer ${actor === "breakglass" ? "test-bg-key" : `${actor}-dev-key`}`,
        "content-type": "application/json",
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, json: await res.json().catch(() => ({})) };
  };
  return {
    store,
    service,
    call,
    cleanup: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

afterEach(async () => {
  if (cleanupFn) await cleanupFn();
  cleanupFn = undefined;
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  tmpRoot = "";
});

let cleanupFn: (() => Promise<void>) | undefined;

function freshRoot() {
  if (!tmpRoot) tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "b151-root-"));
}

test("batch: flat op-level keys accepted (fields wrapper optional)", async () => {
  freshRoot();
  const { service, call, cleanup } = await setup();
  cleanupFn = cleanup;
  service.ensureWorkflowMirror("atelier", "");
  const tip = (await call("GET", "/v1/tip")).json.sha;
  const r = await call("POST", "/v1/batch", {
    ops: [
      {
        op: "create_work",
        beneficiary: "alice",
        summary: "flat shape",
        success_criteria: "no fields wrapper needed",
      },
      { op: "claim", due_date: "2099-05-05" },
    ],
    base_sha: tip,
  });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.deepEqual(r.json.applied, ["create_work", "claim"]);
  assert.equal(r.json.piece.owner, "alice");
});

test("#25: unknown fields named in ignored[], batch rejects them outright", async () => {
  freshRoot();
  const { service, call, cleanup } = await setup();
  cleanupFn = cleanup;
  service.ensureWorkflowMirror("atelier", "");
  const tip = (await call("GET", "/v1/tip")).json.sha;

  // Hard surface (1.6.0): unknown fields are rejected BY NAME.
  const r = await call("POST", "/v1/work", {
    beneficiary: "alice",
    team: "atelier",
    summary: "s",
    success_criteria: "sc",
    base_sha: tip,
    bogus_field: "not a field",
  });
  assert.equal(r.status, 400);
  assert.equal(r.json.error.code, "INVALID_FIELD");
  assert.match(r.json.error.message, /bogus_field/);
  assert.match(r.json.error.message, /allowed/); // the error teaches the fix

  // Strict surface: batch rejects unknown op keys by name.
  const tip2 = (await call("GET", "/v1/tip")).json.sha;
  const bad = await call("POST", "/v1/batch", {
    ops: [
      {
        op: "create_work",
        beneficiary: "alice",
        summary: "s",
        success_criteria: "sc",
        bogus: 1,
      },
    ],
    base_sha: tip2,
  });
  assert.equal(bad.status, 400);
  assert.equal(bad.json.error.code, "INVALID_FIELD");
  assert.match(bad.json.error.message, /bogus/);
});

test("#25: watches PUT that would wipe everything requires confirm_wipe", async () => {
  freshRoot();
  const { service, call, cleanup } = await setup();
  cleanupFn = cleanup;
  service.ensureWorkflowMirror("atelier", "");
  const tip = (await call("GET", "/v1/tip")).json.sha;

  // A piece that exists in THIS store to watch.
  const seeded = await call("POST", "/v1/work", {
    beneficiary: "alice",
    team: "atelier",
    summary: "watchable",
    success_criteria: "sc",
    base_sha: tip,
  });
  const watchId = seeded.json.piece.id;

  // Set a watch.
  const set = await call("PUT", "/v1/feed/watches", {
    pieces: [watchId],
  });
  assert.equal(set.status, 200, JSON.stringify(set.json));

  // Wipe-shaped PUT (empty arrays) → DESTRUCTIVE_WRITE.
  const wiped = await call("PUT", "/v1/feed/watches", {
    pieces: [],
  });
  assert.equal(wiped.status, 400);
  assert.equal(wiped.json.error.code, "DESTRUCTIVE_WRITE");

  // Confirmed wipe passes; unknown fields are still hard-rejected.
  const ok = await call("PUT", "/v1/feed/watches", {
    pieces: [],
    confirm_wipe: true,
  });
  assert.equal(ok.status, 200);
  const junk = await call("PUT", "/v1/feed/watches", {
    pieces: [],
    confirm_wipe: true,
    junk_field: 1,
  });
  assert.equal(junk.status, 400);
  assert.equal(junk.json.error.code, "INVALID_FIELD");
});

test("historical reads: ?at= reads as-of a commit; diff between commits", async () => {
  freshRoot();
  const { service, call, cleanup } = await setup();
  cleanupFn = cleanup;
  service.ensureWorkflowMirror("atelier", "");
  const tip = (await call("GET", "/v1/tip")).json.sha;
  const created = await call("POST", "/v1/work", {
    beneficiary: "alice",
    team: "atelier",
    summary: "version one",
    success_criteria: "sc",
    base_sha: tip,
  });
  const id = created.json.piece.id;
  const rev1 =
    created.json.piece.rev ??
    (await call("GET", `/v1/pieces/${id}`)).json.piece.rev;
  assert.ok(rev1);

  // Claim (own) then patch — unowned pieces are claim-only.
  service.claim("alice", id, "2099-01-01", service.tip());
  service.patch("alice", {
    id,
    base_sha: service.tip(),
    summary: "version two",
  });

  // ?at= the create commit → summary still "version one".
  const old = await call("GET", `/v1/pieces/${id}?at=${rev1}`);
  assert.equal(old.status, 200);
  assert.equal(old.json.at, rev1);
  assert.equal(old.json.piece.summary, "version one");

  // Diff shows the change.
  const tipNow = (await call("GET", "/v1/tip")).json.sha;
  const diff = await call(
    "GET",
    `/v1/pieces/${id}/diff?from=${rev1}&to=${tipNow}`,
  );
  assert.equal(diff.status, 200);
  assert.match(diff.json.diff, /version one/);
  assert.match(diff.json.diff, /version two/);

  // Unknown at-sha on an existing piece → 404 (did not exist).
  const gone = await call("GET", `/v1/pieces/${id}?at=0000000`);
  assert.equal(gone.status, 404);
  assert.equal(gone.json.error.code, "NOT_FOUND");
  assert.ok(gone.json.requestId);
  assert.ok(gone.json.timestamp);
});

test("N1: list rows flag team_gated for unclaimable work", async () => {
  freshRoot();
  const { service, call, cleanup } = await setup();
  cleanupFn = cleanup;
  service.ensureWorkflowMirror("atelier", "");
  const team = await call("POST", "/v1/teams", {
    name: "gated",
    beneficiary: "alice",
    summary: "s",
    success_criteria: "sc",
    base_sha: (await call("GET", "/v1/tip")).json.sha,
  });
  const work = await call("POST", "/v1/work", {
    beneficiary: "alice",
    team: team.json.piece.id,
    summary: "team work",
    success_criteria: "sc",
    base_sha: team.json.tip,
  });

  // bob is not a member → row flagged.
  const rows = (
    await call("GET", "/v1/pieces?kind=work&status=Open", undefined, "bob")
  ).json.pieces;
  const row = rows.find((p: { id: string }) => p.id === work.json.piece.id);
  assert.equal(row.team_gated, true);

  // After bob joins: unflagged.
  await call(
    "POST",
    `/v1/teams/${team.json.piece.id}/join`,
    { base_sha: (await call("GET", "/v1/tip")).json.sha },
    "bob",
  );
  const rows2 = (
    await call("GET", "/v1/pieces?kind=work&status=Open", undefined, "bob")
  ).json.pieces;
  const row2 = rows2.find((p: { id: string }) => p.id === work.json.piece.id);
  assert.equal(row2.team_gated, false);

  // System team work is never gated.
  const sysRow = rows2.find((p: { id: string }) => p.team === "atelier");
  if (sysRow) assert.equal(sysRow.team_gated, false);
});

test("N2: custody_only flags claims that ended without a patch", async () => {
  freshRoot();
  const { service } = await setup();
  service.ensureWorkflowMirror("atelier", "");
  const work = service.createWork("alice", {
    beneficiary: "alice",
    team: "atelier",
    summary: "s",
    successCriteria: "sc",
    base_sha: service.tip(),
  });
  const id = work.doc.frontmatter.id;
  service.claim("bob", id, "2099-01-01", service.tip());
  service.claim("carol", id, "2099-01-02", service.tip());
  assert.equal(service.custodyOnly(service.get(id).frontmatter), true);

  // A patch after the last claim clears the marker.
  service.patch("carol", { id, base_sha: service.tip(), summary: "real work" });
  assert.equal(service.custodyOnly(service.get(id).frontmatter), false);
});

test("N5: owner-clears record the acting actor", async () => {
  freshRoot();
  const { service, call, cleanup } = await setup();
  cleanupFn = cleanup;
  service.ensureWorkflowMirror("atelier", "");
  const work = service.createWork("alice", {
    beneficiary: "alice",
    team: "atelier",
    summary: "s",
    successCriteria: "sc",
    base_sha: (await call("GET", "/v1/tip")).json.sha,
  });
  service.claim("bob", work.doc.frontmatter.id, "2099-01-01", service.tip());

  // Break-glass clear, attributed to the operator account.
  // (1.6.0: the HTTP breakglass endpoint is removed — operator override
  // runs on the host via the CLI/service; attribution still recorded.)
  const bg = service.breakglassPatch({
    id: work.doc.frontmatter.id,
    clear_owner: true,
    acting_actor: "carol",
    base_sha: service.tip(),
  });
  const after = service.get(work.doc.frontmatter.id);
  assert.equal(after.frontmatter.owner, "");
  const last = after.frontmatter.events[after.frontmatter.events.length - 1];
  assert.equal(last.type, "patch");
  assert.equal(last.by, "carol");
});
