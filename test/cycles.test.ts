import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";
import { authConfigFromParts } from "../src/auth/users.js";
import { parsePiece, pathFor } from "../src/docs/parse.js";
import { GitStore } from "../src/git/store.js";
import {
  CYCLES,
  CYCLES_ID,
  CYCLES_PATH,
  TEAM_EDITOR_CYCLE_KEY,
  checkCyclesDrift,
} from "../src/policy/cycles.js";
import { AtelierService } from "../src/service.js";

let tmpRoot: string;

function setup(opts: { users?: string[] } = {}) {
  const tmp = fs.mkdtempSync(path.join(tmpRoot, "cycles-"));
  const store = new GitStore({
    bareDir: path.join(tmp, "canonical.git"),
    workTree: path.join(tmp, "worktree"),
  });
  store.initIfNeeded();
  const users = opts.users ?? ["alice", "bob", "carol"];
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
  return { tmp, store, service, auth };
}

afterEach(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  tmpRoot = "";
});

function freshRoot() {
  if (!tmpRoot)
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cycles-root-"));
}

test("boot seeds meta/cycles.md mirror (id CYCLES) with no drift", () => {
  freshRoot();
  const { service, store } = setup();
  service.ensureWorkflowMirror("atelier", "");

  const raw = store.readFile(CYCLES_PATH);
  assert.ok(raw, "meta/cycles.md seeded at boot");
  const doc = parsePiece(CYCLES_PATH, raw);
  assert.equal(doc.frontmatter.id, CYCLES_ID);
  assert.equal(doc.frontmatter.kind, "workflow");
  assert.equal(doc.frontmatter.close_reason, "Authoritative");
  assert.deepEqual(service.checkWorkflowDrift(), []);

  // Mirror body names all 10 cycles + keys.
  for (const c of CYCLES) {
    assert.ok(
      doc.body.notes.includes(`${c.num} - ${c.name}`),
      `mirror names cycle ${c.num} - ${c.name}`,
    );
    assert.ok(doc.body.notes.includes(`[key: ${c.key}]`));
  }
  assert.deepEqual(checkCyclesDrift(doc.body.notes), []);
});

test("cycles mirror drift is repaired from code authority at boot", () => {
  freshRoot();
  const { service, store } = setup();
  service.ensureWorkflowMirror("atelier", "");

  // Corrupt the mirror: drop a cycle heading.
  const raw = store.readFile(CYCLES_PATH);
  assert.ok(raw);
  const broken = raw.replace(
    "### 4 - Remediation Cycle [key: remediation]",
    "### 4 - [redacted]",
  );
  store.writeFiles(
    [{ path: CYCLES_PATH, content: broken }],
    "corrupt cycles mirror",
    "atelier",
    service.tip(),
  );
  assert.ok(
    service.checkWorkflowDrift().some((f) => f.message.includes("Remediation")),
    "drift detectable",
  );

  service.ensureWorkflowMirror("atelier", service.tip());
  assert.deepEqual(service.checkWorkflowDrift(), []);
});

test("zero-ceremony default: work without team lands on system team and is claimable without joining", () => {
  freshRoot();
  const { service } = setup();
  service.ensureWorkflowMirror("atelier", "");
  const tip = service.tip();

  const { doc } = service.createWork("alice", {
    user: "alice",
    summary: "Simple task, no ceremony",
    successCriteria: "Done without team setup",
    base_sha: tip,
  });
  assert.equal(doc.frontmatter.team, "atelier");

  // Any allowlisted actor may claim on the system team — no join step.
  const claimed = service.claim(
    "bob",
    doc.frontmatter.id,
    "2099-01-01",
    service.tip(),
  );
  assert.equal(claimed.doc.frontmatter.owner, "bob");
});

test("createTeam cycles:true materializes 10 unowned cycle work pieces in one commit", () => {
  freshRoot();
  const { service } = setup();
  service.ensureWorkflowMirror("atelier", "");

  const before = service.tip();
  const out = service.createTeam("alice", {
    name: "Programme team",
    user: "alice",
    summary: "Adopts the cycle programme",
    successCriteria: "10 cycles owned by team members",
    base_sha: service.tip(),
    cycles: true,
  });

  assert.equal(out.created.length, CYCLES.length);
  const keys = out.created.map((d) => d.frontmatter.cycle);
  assert.deepEqual(keys.sort(), CYCLES.map((c) => c.key).sort());
  for (const piece of out.created) {
    assert.equal(piece.frontmatter.kind, "work");
    assert.equal(piece.frontmatter.team, out.doc.frontmatter.id);
    assert.equal(piece.frontmatter.owner, "");
    assert.equal(piece.frontmatter.due_date, null);
    assert.equal(piece.frontmatter.status, "Open");
    assert.ok(piece.body.summary.startsWith("Cycle "));
  }
  // All 10 + team in ONE commit.
  const commits = service.repo.logCommits({ maxCommits: 5 });
  const since = commits.findIndex((c) => c.sha === before);
  const cycleCommit = commits[since - 1];
  assert.equal(cycleCommit.changes.length, CYCLES.length + 1);

  // List filter by cycle key.
  const discovery = service.list({ cycle: "discovery" });
  assert.equal(discovery.length, 1);
  assert.ok(discovery[0].body.summary.includes("Discovery"));
});

test("join⇒claim: joining a seeded team claims the earliest unowned cycle", () => {
  freshRoot();
  const { service } = setup();
  service.ensureWorkflowMirror("atelier", "");
  const team = service.createTeam("alice", {
    name: "Cycle team",
    user: "alice",
    summary: "s",
    successCriteria: "sc",
    base_sha: service.tip(),
    cycles: true,
  });

  const join = service.joinTeam("bob", team.doc.frontmatter.id, service.tip());
  assert.ok(join.claimed_cycle_id, "a cycle was claimed");
  assert.deepEqual(join.warnings, []);
  const claimed = join.claimed_cycle_id && service.get(join.claimed_cycle_id);
  assert.ok(claimed);
  assert.equal(claimed.frontmatter.owner, "bob");
  assert.ok(claimed.frontmatter.due_date, "due_date set (anti-zombie)");
  assert.ok(
    claimed.body.summary.includes("Cycle 1 —"),
    "earliest programme cycle first when all due dates null",
  );
  // Roster updated in the same commit.
  assert.ok(join.doc.body.links.includes("- member: bob"));
});

test("join⇒claim: explicit cycle_id wins; owned cycles are not claimable; exhausted join warns", () => {
  freshRoot();
  const { service } = setup();
  service.ensureWorkflowMirror("atelier", "");
  const team = service.createTeam("carol", {
    name: "Exhausted team",
    user: "carol",
    summary: "s",
    successCriteria: "sc",
    base_sha: service.tip(),
    cycles: true,
  });
  const teamId = team.doc.frontmatter.id;

  const cycles = service
    .list({ team: teamId })
    .filter((d) => d.frontmatter.cycle);
  const km = cycles.find((d) => d.frontmatter.cycle === TEAM_EDITOR_CYCLE_KEY);
  assert.ok(km);

  // Explicit pick.
  const join = service.joinTeam("alice", teamId, service.tip(), {
    cycle_id: km.frontmatter.id,
  });
  assert.equal(join.claimed_cycle_id, km.frontmatter.id);

  // Same cycle again → rejected.
  assert.throws(
    () =>
      service.joinTeam("bob", teamId, service.tip(), {
        cycle_id: km.frontmatter.id,
      }),
    /not an unowned open cycle/,
  );

  // Second actor picks a different free cycle (programme order).
  const join2 = service.joinTeam("bob", teamId, service.tip());
  assert.ok(
    join2.claimed_cycle_id && join2.claimed_cycle_id !== km.frontmatter.id,
  );

  // Owner of the KM cycle may edit the team piece; the other cycle owner may not.
  const patched = service.patch("alice", {
    id: teamId,
    base_sha: service.tip(),
    summary: "Team summary maintained by KM owner",
  });
  assert.equal(patched.doc.body.summary, "Team summary maintained by KM owner");
  assert.throws(
    () =>
      service.patch("bob", {
        id: teamId,
        base_sha: service.tip(),
        summary: "not my documentation",
      }),
    /only the owner may modify/,
  );

  // Claim all remaining cycles, then joining still succeeds but warns.
  for (const piece of cycles) {
    if (!piece.frontmatter.owner) {
      service.claim("carol", piece.frontmatter.id, "2099-01-01", service.tip());
    }
  }
  const late = service.joinTeam("alice", teamId, service.tip());
  assert.equal(late.claimed_cycle_id, null);
  assert.ok(late.warnings.includes("no_cycle_claimed"));
  assert.ok(late.doc.body.links.includes("- member: alice"));
});

test("members-only claiming: non-member is rejected until they join; system team stays open", () => {
  freshRoot();
  const { service } = setup();
  service.ensureWorkflowMirror("atelier", "");
  const team = service.createTeam("alice", {
    name: "Closed-claim team",
    user: "alice",
    summary: "s",
    successCriteria: "sc",
    base_sha: service.tip(),
  });

  const work = service.createWork("alice", {
    user: "alice",
    team: team.doc.frontmatter.id,
    summary: "Team work",
    successCriteria: "sc",
    base_sha: service.tip(),
  });

  // bob is not a member → NOT_TEAM_MEMBER.
  assert.throws(
    () =>
      service.claim(
        "bob",
        work.doc.frontmatter.id,
        "2099-01-01",
        service.tip(),
      ),
    (e: Error) => {
      assert.equal((e as { code?: string }).code, "not_team_member");
      return true;
    },
  );

  // Join (no cycles on this team → roster join + warning), then claim works.
  const join = service.joinTeam("bob", team.doc.frontmatter.id, service.tip());
  assert.ok(join.warnings.includes("no_cycle_claimed"));
  const claimed = service.claim(
    "bob",
    work.doc.frontmatter.id,
    "2099-01-01",
    service.tip(),
  );
  assert.equal(claimed.doc.frontmatter.owner, "bob");

  // Owner transfer to a NON-member is membership-scoped: bob (owner, member)
  // cannot hand the piece to carol until she joins.
  assert.throws(
    () =>
      service.patch("bob", {
        id: work.doc.frontmatter.id,
        base_sha: service.tip(),
        owner: "carol",
        due_date: "2099-02-01",
      }),
    (e: Error) => {
      assert.equal((e as { code?: string }).code, "not_team_member");
      return true;
    },
  );
  service.joinTeam("carol", team.doc.frontmatter.id, service.tip());
  const transferred = service.patch("bob", {
    id: work.doc.frontmatter.id,
    base_sha: service.tip(),
    owner: "carol",
    due_date: "2099-02-01",
  });
  assert.equal(transferred.doc.frontmatter.owner, "carol");
});

test("pathFor maps CYCLES to meta/cycles.md", () => {
  assert.equal(pathFor("workflow", CYCLES_ID), CYCLES_PATH);
});
