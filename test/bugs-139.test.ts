import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";
import { authConfigFromParts } from "../src/auth/users.js";
import { parsePiece } from "../src/docs/parse.js";
import { GitStore } from "../src/git/store.js";
import {
  GATE_CHANGELOG_PATH,
  parseDeployedSkillVersion,
  seedGateChangelogNotes,
} from "../src/http/gate-changelog.js";
import { SKILL_VERSION } from "../src/http/skill-content.js";
import { AtelierService } from "../src/service.js";

let tmpRoot: string;

function setup() {
  const tmp = fs.mkdtempSync(path.join(tmpRoot, "b139-"));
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
  });
  const service = new AtelierService(store, {
    requireBaseSha: true,
    auth,
    idempotencyDir: path.join(tmp, "idempotency"),
  });
  return { store, service, auth };
}

afterEach(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  tmpRoot = "";
});

function freshRoot() {
  if (!tmpRoot) tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "b139-root-"));
}

test("B1: beneficiary may fire unsatisfactory without being the owner", () => {
  freshRoot();
  const { service } = setup();
  service.ensureWorkflowMirror("atelier", "");

  // alice creates with beneficiary-suffixed nickname; bob claims ownership.
  const work = service.createWork("alice", {
    beneficiary: "Alice (alice)",
    team: "atelier",
    summary: "results belong to alice",
    successCriteria: "sc",
    base_sha: service.tip(),
  });
  service.claim("bob", work.doc.frontmatter.id, "2099-01-01", service.tip());

  // bob claims (owner=bob), completes the work; alice — the beneficiary,
  // not the owner — objects via unsatisfactory (reopens).
  service.event("bob", work.doc.frontmatter.id, "complete", service.tip());

  // alice is not the owner and the beneficiary field is not her actor id — the
  // beneficiary resolution is what authorizes her unsatisfactory.
  const out = service.event(
    "alice",
    work.doc.frontmatter.id,
    "unsatisfactory",
    service.tip(),
  );
  assert.equal(out.doc.frontmatter.status, "Open");
  assert.equal(out.doc.frontmatter.owner, "bob");

  // 4.0.1: on system-team pieces the challenge right is membership-exempt —
  // carol (no relation) may fire it too. The member/non-member distinction
  // is pinned on a non-system team fixture in beneficiary.test.ts.
  service.event("bob", work.doc.frontmatter.id, "complete", service.tip());
  const carolFired = service.event(
    "carol",
    work.doc.frontmatter.id,
    "unsatisfactory",
    service.tip(),
  );
  assert.equal(carolFired.doc.frontmatter.status, "Open");
});

test("B2a: fresh-state mutation — foreign patch rejected, owner's patch merges on fresh state", () => {
  freshRoot();
  const { service } = setup();
  service.ensureWorkflowMirror("atelier", "");

  const work = service.createWork("alice", {
    beneficiary: "alice",
    team: "atelier",
    summary: "original",
    successCriteria: "sc",
    base_sha: service.tip(),
  });
  const id = work.doc.frontmatter.id;

  // bob claims (owner=bob, due set).
  service.claim("bob", id, "2099-01-01", service.tip());

  // alice patches content with a FRESH tip — rejected: the gate's read is
  // post-sync, so a stale-content writer cannot silently take over (the
  // phantom-claim clobber class).
  assert.throws(
    () =>
      service.patch("alice", {
        id,
        base_sha: service.tip(),
        summary: "alice adds context",
      }),
    (e: Error) => (e as { code?: string }).code === "not_owner",
  );

  // The owner's own patch merges fields onto the FRESH state: untouched
  // fields (owner, due_date) keep their current values.
  const patched = service.patch("bob", {
    id,
    base_sha: service.tip(),
    summary: "bob adds context",
  });
  assert.equal(patched.doc.frontmatter.owner, "bob");
  assert.equal(patched.doc.frontmatter.due_date, "2099-01-01");
  assert.equal(patched.doc.body.summary, "bob adds context");
});

test("B2b: claims/patches are recorded in events[] and capped (create kept)", () => {
  freshRoot();
  const { service } = setup();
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
  service.patch("bob", { id, base_sha: service.tip(), summary: "s2" });

  const after = service.get(id);
  const types = after.frontmatter.events.map((e) => e.type);
  assert.deepEqual(types, ["create", "claim", "patch"]);
  assert.equal(after.frontmatter.events[1].by, "bob");
  assert.equal(after.frontmatter.events[2].by, "bob");

  // Cap: first event survives, tail bounded.
  for (let i = 0; i < 120; i++) {
    service.patch("bob", {
      id,
      base_sha: service.tip(),
      notes: `rev ${i}`,
    });
  }
  const capped = service.get(id);
  assert.ok(capped.frontmatter.events.length <= 100);
  assert.equal(capped.frontmatter.events[0].type, "create");
  assert.equal(
    capped.frontmatter.events[capped.frontmatter.events.length - 1].type,
    "patch",
  );
});

test("B2c: if_match rejects writes against a stale piece revision", () => {
  freshRoot();
  const { service } = setup();
  service.ensureWorkflowMirror("atelier", "");
  const work = service.createWork("alice", {
    beneficiary: "alice",
    team: "atelier",
    summary: "s",
    successCriteria: "sc",
    base_sha: service.tip(),
  });
  const id = work.doc.frontmatter.id;
  const staleRev = service.rev(id);
  assert.ok(staleRev);

  service.claim("bob", id, "2099-01-01", service.tip());

  // alice's patch carries the PRE-claim rev → rejected even with fresh tip.
  assert.throws(
    () =>
      service.patch("alice", {
        id,
        base_sha: service.tip(),
        summary: "clobber attempt",
        if_match: staleRev,
      }),
    (e: Error) => (e as { code?: string }).code === "stale_content",
  );

  // With the CURRENT rev it passes.
  const freshRev = service.rev(id);
  assert.ok(freshRev && freshRev !== staleRev);
  const ok = service.patch("bob", {
    id,
    base_sha: service.tip(),
    summary: "safe write",
    if_match: freshRev,
  });
  assert.equal(ok.doc.body.summary, "safe write");
});

test("B3: /v1/history path entries carry the commit actor", () => {
  freshRoot();
  const { service } = setup();
  service.ensureWorkflowMirror("atelier", "");
  const work = service.createWork("alice", {
    beneficiary: "alice",
    team: "atelier",
    summary: "s",
    successCriteria: "sc",
    base_sha: service.tip(),
  });
  service.claim("bob", work.doc.frontmatter.id, "2099-01-01", service.tip());

  const hist = service.history(work.doc.frontmatter.id, 5);
  const actors = hist.commits.map((c) => c.actor);
  assert.ok(actors.includes("alice"), `create commit attributed: ${actors}`);
  assert.ok(actors.includes("bob"), `claim commit attributed: ${actors}`);
});

test("B4: changelog version line is rewritten down on downgrade, then stable", () => {
  freshRoot();
  const { store, service } = setup();
  service.ensureWorkflowMirror("atelier", "");
  // Plant a legacy changelog piece claiming a MUCH newer version than the binary.
  const planted = `---
id: GATE_CHANGELOG
kind: workflow
status: Closed
close_reason: Authoritative
rodit_id: atelier
owner: atelier
beneficiary: atelier
team: atelier
due_date: '2099-12-31'
approved_by: null
inspired_by: null
duplicate_of: null
events: []
---
## Summary

Changelog.

## Success Criteria

sc

## Notes

${seedGateChangelogNotes("9.9.9")}

## Links

`;
  store.writeFiles(
    [{ path: GATE_CHANGELOG_PATH, content: planted }],
    "plant future changelog",
    "atelier",
    "",
  );
  service.ensureGateChangelog("atelier", service.tip());
  assert.equal(store.readFile(GATE_CHANGELOG_PATH), null);
  const doc = parsePiece(
    "meta/workflow.md",
    store.readFile("meta/workflow.md") ?? "",
  );
  assert.equal(parseDeployedSkillVersion(doc.body.notes), SKILL_VERSION);
  // Release sections are history — kept.
  assert.ok(doc.body.notes.includes("### 1.3.9"));

  // Second boot: no update needed.
  assert.equal(
    service.ensureGateChangelog("atelier", service.tip()),
    service.tip(),
  );
});

test("mirror: boot repairs workflow mirrors missing the beneficiary rule", () => {
  freshRoot();
  const { service, store } = setup();
  service.ensureWorkflowMirror("atelier", "");
  // Simulate an OLD deployed mirror: strip the beneficiary phrase.
  const raw = store.readFile("meta/workflow.md");
  assert.ok(raw);
  const stale = raw
    .split("\n")
    .filter((l) => !l.includes("actor resolved from beneficiary"))
    .join("\n");
  store.writeFiles(
    [{ path: "meta/workflow.md", content: stale }],
    "plant stale workflow mirror",
    "atelier",
    service.tip(),
  );
  assert.ok(
    service.checkWorkflowDrift().some((f) => f.message.includes("beneficiary")),
  );
  service.ensureWorkflowMirror("atelier", service.tip());
  assert.deepEqual(service.checkWorkflowDrift(), []);
});
