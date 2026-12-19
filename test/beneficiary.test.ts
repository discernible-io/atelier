import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";
import { authConfigFromParts } from "../src/auth/users.js";
import { parsePiece } from "../src/docs/parse.js";
import { GitStore } from "../src/git/store.js";
import { AtelierService } from "../src/service.js";
import { WatchStore } from "../src/store/watches.js";

let tmpRoot = "";

function setup() {
  const tmp = fs.mkdtempSync(path.join(tmpRoot, "ben-"));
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
  const watches = new WatchStore(path.join(tmp, "watches"));
  const service = new AtelierService(store, {
    requireBaseSha: true,
    auth,
    idempotencyDir: path.join(tmp, "idempotency"),
    watches,
  });
  service.ensureWorkflowMirror("atelier", "");
  return { service, watches };
}

afterEach(() => {
  if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
  tmpRoot = "";
});

function freshRoot() {
  if (!tmpRoot) tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ben-root-"));
}

test("dual-read: legacy YAML user becomes beneficiary", () => {
  const raw = `---
id: legacy-user
kind: work
status: Open
close_reason: null
rodit_id: alice
owner: ""
user: Alice (alice)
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
  const doc = parsePiece("work/legacy-user.md", raw);
  assert.equal(doc.frontmatter.beneficiary, "Alice (alice)");
});

test("create with resolvable beneficiary auto-subscribes", () => {
  freshRoot();
  const { service, watches } = setup();
  const created = service.createWork("alice", {
    beneficiary: "Bob (bob)",
    team: "atelier",
    summary: "for bob",
    successCriteria: "sc",
    base_sha: service.tip(),
  });
  const w = watches.get("bob");
  assert.ok(w.pieces.includes(created.doc.frontmatter.id));
});

test("plain nickname does not auto-subscribe", () => {
  freshRoot();
  const { service, watches } = setup();
  const created = service.createWork("alice", {
    beneficiary: "just-a-nickname",
    team: "atelier",
    summary: "no resolve",
    successCriteria: "sc",
    base_sha: service.tip(),
  });
  assert.deepEqual(watches.get("alice").pieces, []);
  assert.deepEqual(watches.get("bob").pieces, []);
  assert.equal(created.doc.frontmatter.beneficiary, "just-a-nickname");
});

test("changing beneficiary unsubscribes previous and subscribes next", () => {
  freshRoot();
  const { service, watches } = setup();
  const created = service.createWork("alice", {
    beneficiary: "Alice (alice)",
    team: "atelier",
    summary: "handoff",
    successCriteria: "sc",
    base_sha: service.tip(),
    owner: "alice",
    due_date: "2099-01-01",
  });
  const id = created.doc.frontmatter.id;
  assert.ok(watches.get("alice").pieces.includes(id));

  service.patch("alice", {
    id,
    beneficiary: "Bob (bob)",
    base_sha: service.tip(),
  });
  assert.ok(!watches.get("alice").pieces.includes(id));
  assert.ok(watches.get("bob").pieces.includes(id));
});

test("clearing beneficiary removes watch", () => {
  freshRoot();
  const { service, watches } = setup();
  const created = service.createWork("alice", {
    beneficiary: "Bob (bob)",
    team: "atelier",
    summary: "clear me",
    successCriteria: "sc",
    base_sha: service.tip(),
  });
  const id = created.doc.frontmatter.id;
  assert.ok(watches.get("bob").pieces.includes(id));
  service.patch("alice", {
    id,
    beneficiary: "",
    base_sha: service.tip(),
  });
  assert.ok(!watches.get("bob").pieces.includes(id));
});

test("shore-ramp-awoke: challenge rights on a non-system team (4.0.1)", () => {
  freshRoot();
  const { service } = setup();
  // bob creates a fixture team (non-system) and owns both pieces in it.
  const team = service.createTeam("bob", {
    name: "challengers",
    beneficiary: "bob",
    summary: "challenge-rights fixture",
    successCriteria: "sc",
    base_sha: service.tip(),
  });
  const teamId = team.doc.frontmatter.id;
  // bob owns; alice is the beneficiary in both forms.
  const bare = service.createWork("bob", {
    beneficiary: "docs", // bare nickname — resolves to no actor
    team: teamId,
    summary: "bare beneficiary fixture",
    successCriteria: "sc",
    base_sha: service.tip(),
  });
  const resolvable = service.createWork("bob", {
    beneficiary: "Alice (alice)", // resolvable form
    team: teamId,
    summary: "resolvable beneficiary fixture",
    successCriteria: "sc",
    base_sha: service.tip(),
  });
  const bareId = bare.doc.frontmatter.id;
  const resolvableId = resolvable.doc.frontmatter.id;

  // bob claims both (create is unowned), then closes them (unsatisfactory
  // challenges a CLOSED record).
  service.claim("bob", bareId, "2099-01-01", service.tip());
  service.claim("bob", resolvableId, "2099-01-01", service.tip());
  service.event("bob", bareId, "complete", service.tip());
  service.event("bob", resolvableId, "complete", service.tip());

  // Bare nickname + alice is NOT a team member: not owner, resolves to no
  // actor, not on the roster → 403.
  assert.throws(
    () => service.event("alice", bareId, "unsatisfactory", service.tip()),
    (e: Error) => e.message.includes("only the owner, the beneficiary"),
  );

  // Resolvable form: alice fires unsatisfactory (challenge right holds).
  const reopened = service.event(
    "alice",
    resolvableId,
    "unsatisfactory",
    service.tip(),
  );
  assert.equal(reopened.doc.frontmatter.status, "Open");

  // 4.0.1 member right: alice self-joins the fixture team → now even the
  // bare-beneficiary Closed piece challenges (membership = responsibility).
  const join = service.joinTeam("alice", teamId, service.tip());
  assert.equal(join.doc.frontmatter.status, "Closed");
  const memberFired = service.event(
    "alice",
    bareId,
    "unsatisfactory",
    service.tip(),
  );
  assert.equal(memberFired.doc.frontmatter.status, "Open");
});
