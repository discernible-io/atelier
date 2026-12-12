import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { authConfigFromParts } from "../src/auth/users.js";
import { GitStore } from "../src/git/store.js";
import {
  formatWorkflowMirrorNotes,
  formatWorkflowMirrorSuccessCriteria,
} from "../src/policy/workflow.js";
import { AtelierService } from "../src/service.js";

let tmp: string;
let service: AtelierService;
let store: GitStore;

before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "atelier-wf-"));
  const bareDir = path.join(tmp, "canonical.git");
  const workTree = path.join(tmp, "worktree");
  const idempotencyDir = path.join(tmp, "idempotency");
  store = new GitStore({ bareDir, workTree });
  store.initIfNeeded();
  const auth = authConfigFromParts({
    users: ["alice"],
    apiKeysRaw: "alice=alice-dev-key",
  });
  service = new AtelierService(store, {
    requireBaseSha: false,
    auth,
    idempotencyDir,
  });
});

after(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

test("ensureWorkflowMirror repairs stale mirror and seeds system team", () => {
  const stale = `---
id: WORKFLOW
kind: workflow
status: Open
close_reason: null
owner: atelier
beneficiary: atelier
team: atelier
due_date: null
approved_by: null
inspired_by: null
duplicate_of: null
events: []
---
## Summary

Old mirror.

## Success Criteria

CI/gate rejects drift: statuses Open|Closed; close_reason Completed|Abandoned|Duplicated; events create|complete|abandon|duplicate|unsatisfactory with documented transitions.

## Notes

Statuses: Open, Closed
Close reasons: Completed, Abandoned, Duplicated
Events: create|complete|abandon|duplicate|unsatisfactory

## Links

`;
  store.writeFiles(
    [{ path: "meta/workflow.md", content: stale }],
    "plant stale workflow",
    "atelier",
    "",
  );

  assert.ok(
    service
      .checkWorkflowDrift()
      .some(
        (f) => f.severity === "error" && f.message.includes("Authoritative"),
      ),
  );

  service.ensureWorkflowMirror("atelier", service.tip());

  const findings = service.checkWorkflowDrift();
  assert.equal(
    findings.filter((f) => f.severity === "error").length,
    0,
    findings.map((f) => f.message).join("; "),
  );

  const raw = store.readFile("meta/workflow.md");
  assert.ok(raw);
  assert.ok(raw.includes("Authoritative"));
  assert.ok(raw.includes("communicate"));
  assert.ok(raw.includes(formatWorkflowMirrorSuccessCriteria().slice(0, 40)));
  assert.ok(raw.includes(formatWorkflowMirrorNotes().split("\n")[0]));

  const workflow = service.get("WORKFLOW");
  assert.equal(workflow.frontmatter.kind, "workflow");
  assert.equal(workflow.frontmatter.status, "Closed");
  assert.equal(workflow.frontmatter.close_reason, "Authoritative");

  const team = service.get("atelier");
  assert.equal(team.frontmatter.kind, "team");
  assert.equal(team.frontmatter.id, "atelier");
  assert.equal(team.frontmatter.status, "Closed");
  assert.equal(team.frontmatter.close_reason, "Authoritative");
});

test("ensureWorkflowMirror leaves Open teams open (reopen survives boot)", () => {
  service.ensureWorkflowMirror("atelier", service.tip());
  const created = service.createTeam("alice", {
    name: "open-squad",
    beneficiary: "alice",
    summary: "Squad",
    successCriteria: "ship",
    base_sha: service.tip(),
  });
  assert.equal(created.doc.frontmatter.status, "Closed");
  assert.equal(created.doc.frontmatter.close_reason, "Authoritative");

  // Plant an Open team (intentional reopen / legacy) — boot must not re-seal.
  const openTeam = `---
id: LEGACYTEAM
kind: team
status: Open
close_reason: null
rodit_id: alice
owner: alice
beneficiary: alice
team: LEGACYTEAM
due_date: null
approved_by: null
inspired_by: null
duplicate_of: null
events: []
---
## Summary

Legacy open team.

## Success Criteria

exists

## Notes

## Links

- member: alice
`;
  store.writeFiles(
    [{ path: "teams/LEGACYTEAM.md", content: openTeam }],
    "plant open team",
    "atelier",
    "",
  );

  service.ensureWorkflowMirror("atelier", service.tip());
  const leftOpen = service.get("LEGACYTEAM");
  assert.equal(leftOpen.frontmatter.status, "Open");
  assert.equal(leftOpen.frontmatter.close_reason, null);
  assert.match(leftOpen.body.links, /- member: alice/);
});

test("ensureWorkflowMirror reassigns orphaned team owner to gate", () => {
  const orphanTeam = `---
id: ORPHTEAM
kind: team
status: Closed
close_reason: Authoritative
rodit_id: retired-not-in-users
owner: retired-not-in-users
beneficiary: retired-not-in-users
team: ORPHTEAM
due_date: null
approved_by: null
inspired_by: null
duplicate_of: null
events: []
---
## Summary

Team with retired owner.

## Success Criteria

exists

## Notes

## Links

- member: alice
`;
  store.writeFiles(
    [{ path: "teams/ORPHTEAM.md", content: orphanTeam }],
    "plant orphaned team",
    "atelier",
    "",
  );

  service.ensureWorkflowMirror("atelier", service.tip());
  const fixed = service.get("ORPHTEAM");
  assert.equal(fixed.frontmatter.owner, "atelier");
  assert.equal(fixed.frontmatter.rodit_id, "atelier");
  assert.equal(fixed.frontmatter.status, "Closed");
});
