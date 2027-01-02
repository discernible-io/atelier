import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { authConfigFromParts } from "../src/auth/users.js";
import { parsePiece } from "../src/docs/parse.js";
import { GitStore } from "../src/git/store.js";
import {
  GATE_CHANGELOG_PATH,
  parseDeployedSkillVersion,
  seedGateChangelogNotes,
} from "../src/http/gate-changelog.js";
import { SKILL_VERSION } from "../src/http/skill-content.js";
import { AUTHORITATIVE_DUE_DATE } from "../src/policy/rules.js";
import {
  SKILL_CHANGELOG_MARKER,
  splitWorkflowNotes,
} from "../src/policy/workflow.js";
import { AtelierService } from "../src/service.js";

let tmp: string;
let service: AtelierService;
let store: GitStore;

before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "atelier-gcl-"));
  store = new GitStore({
    bareDir: path.join(tmp, "canonical.git"),
    workTree: path.join(tmp, "worktree"),
  });
  store.initIfNeeded();
  service = new AtelierService(store, {
    requireBaseSha: false,
    auth: authConfigFromParts({
      users: ["alice"],
      apiKeysRaw: "alice=alice-dev-key",
    }),
    idempotencyDir: path.join(tmp, "idempotency"),
  });
  service.ensureWorkflowMirror("atelier", "");
});

after(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

test("ensureGateChangelog seeds skill changelog onto WORKFLOW Notes", () => {
  const sha = service.ensureGateChangelog("atelier", service.tip());
  assert.ok(sha);
  const raw = store.readFile("meta/workflow.md");
  assert.ok(raw);
  const doc = parsePiece("meta/workflow.md", raw);
  assert.equal(doc.frontmatter.id, "WORKFLOW");
  assert.equal(doc.frontmatter.due_date, AUTHORITATIVE_DUE_DATE);
  assert.ok(doc.body.notes.includes(SKILL_CHANGELOG_MARKER));
  const ver = parseDeployedSkillVersion(doc.body.notes);
  assert.equal(ver, SKILL_VERSION);
  assert.ok(doc.body.notes.includes("### 1.3.2"));
  assert.equal(store.readFile(GATE_CHANGELOG_PATH), null);
});

test("ensureGateChangelog is idempotent when version unchanged", () => {
  const tip1 = service.tip();
  const tip2 = service.ensureGateChangelog("atelier", tip1);
  assert.equal(tip2, tip1);
});

test("ensureGateChangelog migrates legacy GATE_CHANGELOG then deletes it", () => {
  const lagging = seedGateChangelogNotes("1.3.1");
  store.writeFiles(
    [
      {
        path: GATE_CHANGELOG_PATH,
        content: `---
id: GATE_CHANGELOG
kind: workflow
status: Closed
close_reason: Authoritative
rodit_id: atelier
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

Changelog.

## Success Criteria

sc

## Notes

${lagging}

## Links

`,
      },
    ],
    "plant lagging changelog",
    "atelier",
    "",
  );
  // Strip changelog from WORKFLOW so migration path is used.
  const wf = parsePiece(
    "meta/workflow.md",
    store.readFile("meta/workflow.md") ?? "",
  );
  const { mirror } = splitWorkflowNotes(wf.body.notes);
  store.writeFiles(
    [
      {
        path: "meta/workflow.md",
        content: `---
id: WORKFLOW
kind: workflow
status: Closed
close_reason: Authoritative
rodit_id: atelier
owner: atelier
beneficiary: atelier
team: atelier
due_date: '${AUTHORITATIVE_DUE_DATE}'
approved_by: null
inspired_by: null
duplicate_of: null
events: []
---
## Summary

${wf.body.summary}

## Success Criteria

${wf.body.successCriteria}

## Notes

${mirror}

## Links

${wf.body.links}
`,
      },
    ],
    "strip workflow changelog for migrate test",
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
  assert.ok(doc.body.notes.includes("### 1.3.2"));
  assert.ok(doc.body.notes.includes("### 1.3.4"));
  assert.ok(doc.body.notes.includes(SKILL_CHANGELOG_MARKER));
});

test("Open teams seed with due_date", () => {
  const created = service.createTeam("alice", {
    name: "due-team",
    beneficiary: "alice",
    summary: "s",
    successCriteria: "sc",
    base_sha: service.tip(),
  });
  assert.equal(created.doc.frontmatter.status, "Open");
  assert.equal(created.doc.frontmatter.close_reason, null);
  assert.equal(created.doc.frontmatter.due_date, AUTHORITATIVE_DUE_DATE);
});
