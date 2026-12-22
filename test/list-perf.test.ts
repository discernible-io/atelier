import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { authConfigFromParts } from "../src/auth/users.js";
import { GitStore } from "../src/git/store.js";
import { AtelierService } from "../src/service.js";

function tmpRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "atelier-list-perf-"));
}

function boot(root: string, workName = "wt") {
  const bareDir = path.join(root, "bare.git");
  const workTree = path.join(root, workName);
  const store = new GitStore({ bareDir, workTree });
  store.initIfNeeded();
  const users = ["alice"];
  store.writeUsersAllowlist(users);
  const auth = authConfigFromParts({
    users,
    apiKeysRaw: "alice=alice-dev-key",
  });
  const service = new AtelierService(store, {
    requireBaseSha: true,
    allowMissingTeamBootstrap: true,
    idempotencyDir: path.join(root, `idem-${workName}`),
    auth,
  });
  return { store, service, bareDir, workTree };
}

let root: string;
let service: AtelierService;
let store: GitStore;

before(() => {
  root = tmpRoot();
  ({ service, store } = boot(root));
  service.ensureWorkflowMirror("alice", service.tip() || "");
});

after(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

test("listPage paginates with total/truncated; omit limit returns all", () => {
  let tip = service.tip();
  for (let i = 0; i < 3; i++) {
    const out = service.createWork("alice", {
      beneficiary: "alice",
      summary: `perf piece ${i}`,
      successCriteria: "done",
      base_sha: tip,
    });
    tip = out.sha;
  }
  const all = service.listPage({ kind: "work", sort: "id" });
  assert.ok(all.total >= 3);
  assert.equal(all.truncated, false);
  assert.equal(all.pieces.length, all.total);

  const page = service.listPage({
    kind: "work",
    sort: "id",
    limit: 2,
    offset: 0,
  });
  assert.equal(page.pieces.length, 2);
  assert.equal(page.total, all.total);
  assert.equal(page.truncated, true);
  assert.equal(page.next, 2);

  const rest = service.listPage({
    kind: "work",
    sort: "id",
    limit: 2,
    offset: 2,
  });
  assert.ok(rest.pieces.length >= 1);
  assert.equal(rest.total, all.total);
});

test("list q= matches Summary substring", () => {
  let tip = service.tip();
  const created = service.createWork("alice", {
    beneficiary: "alice",
    summary: "Unique webhook census marker",
    successCriteria: "done",
    base_sha: tip,
  });
  tip = created.sha;
  const hit = service.listPage({ q: "webhook census", kind: "work" });
  assert.ok(
    hit.pieces.some((d) => d.frontmatter.id === created.doc.frontmatter.id),
  );
  const miss = service.listPage({ q: "zzz-no-such-token", kind: "work" });
  assert.equal(miss.total, 0);
});

test("inventory reused across listAll/memberIndex/listBroken for same tip", () => {
  const a = service.listAll();
  const b = service.listAll();
  assert.equal(a, b);
  assert.equal(service.memberIndex(), service.memberIndex());
  assert.equal(service.listBroken(), service.listBroken());
});

test("local write patches warm inventory without a full rebuild", () => {
  const warm = service.listAll();
  const created = service.createWork("alice", {
    beneficiary: "alice",
    summary: "inventory patch specimen",
    successCriteria: "done",
    base_sha: service.tip(),
  });
  const after = service.listAll();
  assert.notEqual(after, warm);
  assert.equal(
    warm.some((d) => d.frontmatter.id === created.doc.frontmatter.id),
    false,
  );
  assert.ok(after.some((d) => d.frontmatter.id === created.doc.frontmatter.id));
  assert.equal(
    service.get(created.doc.frontmatter.id).frontmatter.id,
    created.doc.frontmatter.id,
  );
});

test("pieceWarnings stale_claim from events without git history", () => {
  const tip = service.tip();
  const created = service.createWork("alice", {
    beneficiary: "alice",
    owner: "alice",
    due_date: "2099-01-01",
    summary: "stale claim specimen",
    successCriteria: "done",
    base_sha: tip,
  });
  const doc = service.get(created.doc.frontmatter.id);
  const old = new Date(Date.now() - 20 * 86_400_000).toISOString();
  doc.frontmatter.events = [
    { at: old, by: "alice", type: "create" },
    { at: old, by: "alice", type: "claim" },
  ];
  const warnings = service.pieceWarnings(doc);
  assert.ok(warnings.includes("stale_claim"), warnings.join(","));
});

test("get is O(1) via byId; revOfPath caches", () => {
  const tip = service.tip();
  const created = service.createWork("alice", {
    beneficiary: "alice",
    summary: "rev cache specimen",
    successCriteria: "done",
    base_sha: tip,
  });
  const id = created.doc.frontmatter.id;
  const doc = service.get(id);
  const rev1 = service.revOfPath(doc.path);
  const rev2 = service.revOfPath(doc.path);
  assert.ok(rev1);
  assert.equal(rev1, rev2);
  assert.equal(rev1, created.sha);
});

test("sync-if-behind: second worktree sees sibling writes", () => {
  const twin = boot(root, "wt-b");
  twin.service.ensureWorkflowMirror("alice", twin.service.tip() || "");
  const before = twin.service.listAll().map((d) => d.frontmatter.id);
  const tip = service.tip();
  const created = service.createWork("alice", {
    beneficiary: "alice",
    summary: "replica visible piece",
    successCriteria: "done",
    base_sha: tip,
  });
  const after = twin.service.listAll().map((d) => d.frontmatter.id);
  assert.ok(!before.includes(created.doc.frontmatter.id));
  assert.ok(
    after.includes(created.doc.frontmatter.id),
    `expected ${created.doc.frontmatter.id} in ${after.join(",")}`,
  );
  assert.equal(twin.store.tipSha(), store.upstreamTipSha());
});
