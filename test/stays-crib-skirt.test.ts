import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";
import { authConfigFromParts } from "../src/auth/users.js";
import { GitStore } from "../src/git/store.js";
import { assertWorkRequiredFields } from "../src/policy/rules.js";
import { AtelierService } from "../src/service.js";
import type { Frontmatter } from "../src/types.js";
import { GateError } from "../src/types.js";

let tmpRoot = "";

function setup() {
  const tmp = fs.mkdtempSync(path.join(tmpRoot, "scs-"));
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
  service.ensureWorkflowMirror("atelier", "");
  return { service };
}

afterEach(() => {
  if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
  tmpRoot = "";
});

function freshRoot() {
  if (!tmpRoot) tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "scs-root-"));
}

test("release clears user baton unless explicitly kept", () => {
  freshRoot();
  const { service } = setup();
  const created = service.createWork("alice", {
    user: "Alice (alice)",
    team: "atelier",
    summary: "owned then released",
    successCriteria: "sc",
    base_sha: service.tip(),
    owner: "alice",
    due_date: "2099-01-01",
  });
  assert.equal(created.doc.frontmatter.user, "Alice (alice)");

  const released = service.patch("alice", {
    id: created.doc.frontmatter.id,
    owner: "",
    due_date: null,
    base_sha: service.tip(),
  });
  assert.equal(released.doc.frontmatter.owner, "");
  assert.equal(released.doc.frontmatter.user, "");
  assert.equal(released.doc.frontmatter.due_date, null);
});

test("release can keep baton when user is set in the same PATCH", () => {
  freshRoot();
  const { service } = setup();
  const created = service.createWork("alice", {
    user: "Alice (alice)",
    team: "atelier",
    summary: "release with baton handoff",
    successCriteria: "sc",
    base_sha: service.tip(),
    owner: "alice",
    due_date: "2099-01-01",
  });
  const released = service.patch("alice", {
    id: created.doc.frontmatter.id,
    owner: "",
    due_date: null,
    user: "Bob (bob)",
    base_sha: service.tip(),
  });
  assert.equal(released.doc.frontmatter.owner, "");
  assert.equal(released.doc.frontmatter.user, "Bob (bob)");
});

test("team member may clear stale baton on unowned Open piece", () => {
  freshRoot();
  const { service } = setup();
  const created = service.createWork("alice", {
    user: "stale-actor",
    team: "atelier",
    summary: "already unowned with stale baton",
    successCriteria: "sc",
    base_sha: service.tip(),
  });
  assert.equal(created.doc.frontmatter.owner, "");
  assert.equal(created.doc.frontmatter.user, "stale-actor");

  const cleared = service.patch("bob", {
    id: created.doc.frontmatter.id,
    user: "",
    base_sha: service.tip(),
  });
  assert.equal(cleared.doc.frontmatter.owner, "");
  assert.equal(cleared.doc.frontmatter.user, "");
});

test("unowned empty user allowed; owned empty user rejected", () => {
  const base: Frontmatter = {
    id: "x",
    kind: "work",
    status: "Open",
    close_reason: null,
    rodit_id: "alice",
    owner: "",
    user: "",
    team: "atelier",
    due_date: null,
    time: null,
    approved_by: null,
    inspired_by: null,
    duplicate_of: null,
    events: [],
  };
  assert.doesNotThrow(() => assertWorkRequiredFields(base));
  assert.throws(
    () => assertWorkRequiredFields({ ...base, owner: "alice", user: "" }),
    (e: unknown) =>
      e instanceof GateError &&
      e.code === "invalid_piece" &&
      /user is required when owner is set/.test(e.message),
  );
});
