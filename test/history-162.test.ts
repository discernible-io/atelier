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
  const tmp = fs.mkdtempSync(path.join(tmpRoot, "h162-"));
  const store = new GitStore({
    bareDir: path.join(tmp, "c.git"),
    workTree: path.join(tmp, "wt"),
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
    idempotencyDir: path.join(tmp, "idem"),
  });
  service.ensureWorkflowMirror("atelier", "");
  return { store, service };
}

afterEach(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  tmpRoot = "";
});

function freshRoot() {
  if (!tmpRoot) tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "h162-root-"));
}

test("history commits are timeline-ready: type + changed_fields + actor per commit", () => {
  freshRoot();
  const { service } = setup();
  const w = service.createWork("alice", {
    beneficiary: "alice",
    team: "atelier",
    summary: "history demo",
    successCriteria: "sc",
    base_sha: service.tip(),
  });
  const id = w.doc.frontmatter.id;
  service.claim("alice", id, "2099-01-01", service.tip());
  service.patch("alice", {
    id,
    base_sha: service.tip(),
    summary: "history demo (edited)",
  });
  service.event("alice", id, "success", service.tip());

  const hist = service.history(id, 20);
  const types = hist.commits.map((c) => (c as { type?: string }).type);
  assert.deepEqual(types, ["success", "patch", "claim", "create"]);

  const claim = hist.commits.find(
    (c) => (c as { type?: string }).type === "claim",
  );
  assert.equal(claim?.actor, "alice");
  assert.deepEqual(
    claim && (claim as { changed_fields?: string[] }).changed_fields,
    ["owner", "due_date"],
  );

  const complete = hist.commits.find(
    (c) => (c as { type?: string }).type === "success",
  );
  assert.equal(
    (complete as { close_reason?: string }).close_reason,
    "Succeeded",
  );
});

test("history pages back with ?before (exclusive cursor)", () => {
  freshRoot();
  const { service } = setup();
  const w = service.createWork("alice", {
    beneficiary: "alice",
    team: "atelier",
    summary: "paged demo",
    successCriteria: "sc",
    base_sha: service.tip(),
  });
  const id = w.doc.frontmatter.id;
  // 5×(claim+patch) → create + 10 = 11 commits on the path.
  for (let i = 0; i < 5; i++) {
    service.claim("alice", id, `2099-01-0${i + 1}`, service.tip());
    service.patch("alice", {
      id,
      base_sha: service.tip(),
      notes: `rev ${i}`,
    });
  }

  // Walk back with disjoint pages until genesis (empty page).
  let cursor: string | undefined;
  const seen = new Set<string>();
  let pages = 0;
  for (;;) {
    const page = cursor
      ? service.history(id, 3, cursor)
      : service.history(id, 3);
    if (page.commits.length === 0) break;
    for (const c of page.commits) {
      assert.ok(!seen.has(c.sha), "pages are disjoint (exclusive before)");
      seen.add(c.sha);
    }
    cursor = page.commits[page.commits.length - 1].sha;
    pages++;
    assert.ok(pages < 20, "paging terminates");
  }
  assert.equal(seen.size, 11, `all 11 commits paged (got ${seen.size})`);
});

test("history events[] follow before tip (not always live tip)", () => {
  freshRoot();
  const { service } = setup();
  const w = service.createWork("alice", {
    beneficiary: "alice",
    team: "atelier",
    summary: "events-at-before",
    successCriteria: "sc",
    base_sha: service.tip(),
  });
  const id = w.doc.frontmatter.id;
  const afterCreate = service.tip();
  service.claim("alice", id, "2099-06-01", afterCreate);
  const afterClaim = service.tip();
  service.patch("alice", {
    id,
    base_sha: afterClaim,
    notes: "n1",
  });
  const tipEvents = service.history(id, 5).events;
  assert.ok(tipEvents.length >= 3, "tip has create+claim+patch events");

  const atCreate = service.history(id, 5, afterClaim);
  // before=afterClaim → piece state at afterClaim commit = post-claim, pre-patch
  const typesAtClaim = atCreate.events.map((e) => e.type);
  assert.ok(typesAtClaim.includes("create"));
  assert.ok(typesAtClaim.includes("claim"));
  assert.ok(
    !typesAtClaim.includes("patch"),
    `events at claim tip must not include later patch (got ${typesAtClaim.join(",")})`,
  );

  const tipTypes = tipEvents.map((e) => e.type);
  assert.ok(tipTypes.includes("patch"));
  assert.notDeepEqual(typesAtClaim, tipTypes);
});
