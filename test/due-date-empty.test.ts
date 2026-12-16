/**
 * 2.4.1 leniency: clearing optional date/time fields — `""` accepted as an
 * alias for `null` on create/patch/batch (the INVALID_DUE_DATE message said
 * "or empty"; now the code agrees). Canonical stored form stays `null`.
 * Claim stays strict: a real YYYY-MM-DD is the point of claiming.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";
import { authConfigFromParts } from "../src/auth/users.js";
import { GitStore } from "../src/git/store.js";
import { AtelierService } from "../src/service.js";
import { GateError } from "../src/types.js";

let tmpRoot: string;

function setup() {
  const tmp = fs.mkdtempSync(path.join(tmpRoot, "dueempty-"));
  const store = new GitStore({
    bareDir: path.join(tmp, "canonical.git"),
    workTree: path.join(tmp, "worktree"),
  });
  store.initIfNeeded();
  const users = ["alice"];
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
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  tmpRoot = "";
});

function freshRoot() {
  if (!tmpRoot) tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "dueempty-root-"));
}

test("patch clears time with empty string; due_date stays guarded by anti-zombie", () => {
  freshRoot();
  const { service } = setup();
  const work = service.createWork("alice", {
    beneficiary: "alice",
    team: "atelier",
    summary: "s",
    successCriteria: "sc",
    due_date: "2099-01-01",
    time: "09:30",
    base_sha: service.tip(),
  });
  const id = work.doc.frontmatter.id;
  service.claim("alice", id, "2099-01-01", service.tip());

  // time clears freely — no invariant depends on it.
  const out = service.patch("alice", {
    id,
    base_sha: service.tip(),
    time: "",
  });
  assert.equal(out.doc.frontmatter.time, null);
  assert.equal(out.doc.frontmatter.due_date, "2099-01-01");
  assert.equal(out.doc.frontmatter.owner, "alice", "patch did not touch owner");
  // Clearing due_date while owned+Open violates anti-zombie → still rejected
  // (the alias changes the FORMAT contract, not the state discipline).
  try {
    service.patch("alice", { id, base_sha: service.tip(), due_date: "" });
    assert.fail("expected rejection");
  } catch (e) {
    assert.ok(e instanceof GateError);
    assert.equal((e as GateError).code, "due_date_required_when_owned");
  }
});

test("create accepts empty-string due_date/time as cleared", () => {
  freshRoot();
  const { service } = setup();
  const out = service.createWork("alice", {
    beneficiary: "alice",
    team: "atelier",
    summary: "s",
    successCriteria: "sc",
    due_date: "",
    time: "",
    base_sha: service.tip(),
  });
  assert.equal(out.doc.frontmatter.due_date, null);
  assert.equal(out.doc.frontmatter.time, null);
});

test("batch op clears due_date only in a release-style bundle (anti-zombie holds)", () => {
  freshRoot();
  const { service } = setup();
  const work = service.createWork("alice", {
    beneficiary: "alice",
    team: "atelier",
    summary: "s",
    successCriteria: "sc",
    due_date: "2099-01-01",
    base_sha: service.tip(),
  });
  const id = work.doc.frontmatter.id;
  service.claim("alice", id, "2099-01-01", service.tip());

  // Clearing due_date while owned+Open → anti-zombie rejects (per-op gate).
  try {
    service.batch(
      "alice",
      { id, ops: [{ op: "patch", due_date: "" }] },
      service.tip(),
    );
    assert.fail("expected rejection");
  } catch (e) {
    assert.ok(e instanceof GateError);
    assert.equal((e as GateError).code, "due_date_required_when_owned");
  }
  // Release-style bundle: owner + due_date cleared together → backlog shape.
  const out = service.batch(
    "alice",
    { id, ops: [{ op: "patch", owner: "", due_date: "" }] },
    service.tip(),
  );
  assert.equal(out.doc.frontmatter.owner, "");
  assert.equal(out.doc.frontmatter.due_date, null);
  assert.equal(out.doc.frontmatter.status, "Open");
});

test("release-style patch with empty strings lands the backlog shape", () => {
  freshRoot();
  const { service } = setup();
  const work = service.createWork("alice", {
    beneficiary: "alice",
    team: "atelier",
    summary: "s",
    successCriteria: "sc",
    due_date: "2099-01-01",
    base_sha: service.tip(),
  });
  const id = work.doc.frontmatter.id;
  service.claim("alice", id, "2099-01-01", service.tip());

  const out = service.patch("alice", {
    id,
    base_sha: service.tip(),
    owner: "",
    due_date: "",
  });
  assert.equal(out.doc.frontmatter.owner, "");
  assert.equal(out.doc.frontmatter.due_date, null);
  assert.equal(out.doc.frontmatter.status, "Open");
});

test("claim still requires a real due_date (empty string rejected)", () => {
  freshRoot();
  const { service } = setup();
  const work = service.createWork("alice", {
    beneficiary: "alice",
    team: "atelier",
    summary: "s",
    successCriteria: "sc",
    base_sha: service.tip(),
  });
  try {
    service.claim("alice", work.doc.frontmatter.id, "", service.tip());
    assert.fail("expected rejection");
  } catch (e) {
    assert.ok(
      e instanceof GateError,
      `expected GateError, got ${String(e)}`,
    );
    assert.ok(
      ["invalid_due_date", "due_date_required_when_owned"].includes(
        (e as GateError).code,
      ),
      (e as GateError).code,
    );
  }
  // Batch claim op with "" → same teaching (valid routing: body-id form).
  try {
    service.batch(
      "alice",
      {
        id: work.doc.frontmatter.id,
        ops: [{ op: "claim", due_date: "" }],
      },
      service.tip(),
    );
    assert.fail("expected rejection");
  } catch (e) {
    assert.ok(e instanceof GateError);
    assert.equal((e as GateError).code, "invalid_due_date");
  }
});
