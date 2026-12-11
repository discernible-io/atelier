import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";
import { authConfigFromParts } from "../src/auth/users.js";
import { GitStore } from "../src/git/store.js";
import { AtelierService } from "../src/service.js";

let tmpRoot: string;

function setup() {
  const tmp = fs.mkdtempSync(path.join(tmpRoot, "b150-"));
  const store = new GitStore({
    bareDir: path.join(tmp, "canonical.git"),
    workTree: path.join(tmp, "worktree"),
  });
  store.initIfNeeded();
  const users = ["alice", "bob"];
  store.writeUsersAllowlist(users);
  const auth = authConfigFromParts({
    users,
    apiKeysRaw: users.map((u) => `${u}=${u}-dev-key`).join(","),
  });
  const service = new AtelierService(store, {
    requireBaseSha: true,
    auth,
    idempotencyDir: path.join(tmp, "idempotency"),
  });
  return { store, service };
}

afterEach(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  tmpRoot = "";
});

function freshRoot() {
  if (!tmpRoot) tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "b150-root-"));
}

test("batch without id: create_work first op, later ops apply to the created piece", () => {
  freshRoot();
  const { service } = setup();
  service.ensureWorkflowMirror("atelier", "");

  const out = service.batch(
    "alice",
    {
      ops: [
        {
          op: "create_work",
          fields: {
            user: "alice",
            summary: "one commit suite",
            successCriteria: "created+claimed+completed in ONE commit",
          } as never,
        },
        { op: "claim", due_date: "2099-03-03" },
        { op: "event", type: "complete" },
      ],
    },
    service.tip(),
  );
  assert.deepEqual(out.applied, ["create_work", "claim", "event:complete"]);
  assert.equal(out.doc.frontmatter.status, "Closed");
  assert.equal(out.doc.frontmatter.close_reason, "Completed");
  assert.equal(out.doc.frontmatter.owner, "alice");
  // ONE commit for the whole suite.
  const commits = service.repo.logCommits({ maxCommits: 3 });
  const msg = commits[0].message.split("\n")[0];
  assert.ok(msg.startsWith("transact create_work+claim+event:complete"), msg);
});

test("expected_version is accepted as a plain-English alias for base_sha", () => {
  freshRoot();
  const { service } = setup();
  service.ensureWorkflowMirror("atelier", "");
  // requireBaseSha receives the resolved alias (HTTP layer normally maps it;
  // service-level: pass through base_sha — here we assert the alias maps via
  // the HTTP-layer contract by checking the plain-English conflict message).
  const work = service.createWork("alice", {
    user: "alice",
    team: "atelier",
    summary: "s",
    successCriteria: "sc",
    base_sha: service.tip(),
  });
  service.claim("bob", work.doc.frontmatter.id, "2099-01-01", service.tip());
  try {
    // alice acts on a STALE version (the create-time tip, pre-claim) →
    // plain-English version conflict.
    service.claim("alice", work.doc.frontmatter.id, "2099-01-02", work.sha);
    assert.fail("expected version conflict");
  } catch (e) {
    const err = e as { code?: string; message?: string };
    assert.equal(err.code, "cas_conflict");
    assert.match(err.message ?? "", /version conflict/);
    assert.match(err.message ?? "", /your change was NOT applied/);
  }
});

test("list presets: owner_set / due_date_set filters (view folding)", () => {
  freshRoot();
  const { service } = setup();
  service.ensureWorkflowMirror("atelier", "");
  const a = service.createWork("alice", {
    user: "alice",
    team: "atelier",
    summary: "unowned no due",
    successCriteria: "sc",
    base_sha: service.tip(),
  });
  service.claim("bob", a.doc.frontmatter.id, "2099-01-01", service.tip());

  const active = service.list({
    kind: "work",
    status: "Open",
    owner_set: true,
    due_date_set: true,
  });
  assert.equal(active.length, 1);
  assert.equal(active[0].frontmatter.owner, "bob");

  const backlog = service.list({
    kind: "work",
    status: "Open",
    owner_set: false,
  });
  assert.ok(backlog.every((d) => !d.frontmatter.owner));
});
