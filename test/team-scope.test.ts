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
  const tmp = fs.mkdtempSync(path.join(tmpRoot, "t140-"));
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
  return { store, service };
}

afterEach(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  tmpRoot = "";
});

function freshRoot() {
  if (!tmpRoot) tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "t140-root-"));
}

test("T1: work without team defaults to the membership-exempt system team", () => {
  freshRoot();
  const { service } = setup();
  service.ensureWorkflowMirror("atelier", "");
  const work = service.createWork("alice", {
    beneficiary: "alice",
    summary: "zero ceremony",
    successCriteria: "sc",
    base_sha: service.tip(),
  });
  assert.equal(work.doc.frontmatter.team, "atelier");

  // Any allowlisted actor may claim on the system team — no join step.
  const claimed = service.claim(
    "carol",
    work.doc.frontmatter.id,
    "2099-01-01",
    service.tip(),
  );
  assert.equal(claimed.doc.frontmatter.owner, "carol");
});

test("T1: non-member claim rejected; join (self-service) then claim works", () => {
  freshRoot();
  const { service } = setup();
  service.ensureWorkflowMirror("atelier", "");
  const team = service.createTeam("alice", {
    name: "Scoped team",
    beneficiary: "alice",
    summary: "s",
    successCriteria: "sc",
    base_sha: service.tip(),
  });
  const teamId = team.doc.frontmatter.id;
  const work = service.createWork("alice", {
    beneficiary: "alice",
    team: teamId,
    summary: "team work",
    successCriteria: "sc",
    base_sha: service.tip(),
  });

  assert.throws(
    () =>
      service.claim(
        "bob",
        work.doc.frontmatter.id,
        "2099-01-01",
        service.tip(),
      ),
    (e: Error) => (e as { code?: string }).code === "not_team_member",
  );

  const join = service.joinTeam("bob", teamId, service.tip());
  assert.equal(join.doc.frontmatter.status, "Closed"); // roster join only

  const claimed = service.claim(
    "bob",
    work.doc.frontmatter.id,
    "2099-01-01",
    service.tip(),
  );
  assert.equal(claimed.doc.frontmatter.owner, "bob");

  // Owner transfer to a non-member is scoped too; member transfer works.
  assert.throws(
    () =>
      service.patch("bob", {
        id: work.doc.frontmatter.id,
        base_sha: service.tip(),
        owner: "carol",
        due_date: "2099-02-01",
      }),
    (e: Error) => (e as { code?: string }).code === "not_team_member",
  );
  service.joinTeam("carol", teamId, service.tip());
  const transferred = service.patch("bob", {
    id: work.doc.frontmatter.id,
    base_sha: service.tip(),
    owner: "carol",
    due_date: "2099-02-01",
  });
  assert.equal(transferred.doc.frontmatter.owner, "carol");
});

test("T2: sandbox team seeded at boot, idempotent across boots", () => {
  freshRoot();
  const { service } = setup();
  service.ensureWorkflowMirror("atelier", "");
  const sandbox = service.get("sandbox");
  assert.equal(sandbox.frontmatter.kind, "team");
  assert.equal(sandbox.frontmatter.close_reason, "Authoritative");
  assert.equal(
    sandbox.body.summary,
    "Sandbox team — probe here, not on live docs.",
  );

  // Second boot: nothing to repair, no new commits.
  const tip = service.tip();
  assert.equal(service.ensureWorkflowMirror("atelier", service.tip()), tip);
  assert.equal(service.tip(), tip);
});

test("T4: boot repairs land as per-concern commits (fresh store: mirror, then teams)", () => {
  freshRoot();
  const { service } = setup();
  service.ensureWorkflowMirror("atelier", "");
  const commits = service.repo.logCommits({ maxCommits: 10 });
  const messages = commits.map((c) => c.message);
  const wfIdx = messages.findIndex((m) => m.includes("seed workflow mirror"));
  const teamsIdx = messages.findIndex((m) => m.includes("seed system teams"));
  assert.ok(wfIdx >= 0, "workflow mirror commit exists");
  assert.ok(
    teamsIdx >= 0 && teamsIdx < wfIdx,
    "teams commit is separate and later (newest-first log)",
  );
});

test("T5: unsatisfactory reopens Authoritative team; boot does not re-seal", () => {
  freshRoot();
  const { service } = setup();
  service.ensureWorkflowMirror("atelier", "");
  const team = service.createTeam("alice", {
    name: "Reopenable",
    beneficiary: "alice",
    summary: "roster",
    successCriteria: "charter holds",
    base_sha: service.tip(),
  });
  const id = team.doc.frontmatter.id;
  assert.equal(team.doc.frontmatter.close_reason, "Authoritative");

  const reopened = service.event("alice", id, "unsatisfactory", service.tip());
  assert.equal(reopened.doc.frontmatter.status, "Open");
  assert.equal(reopened.doc.frontmatter.close_reason, null);
  assert.equal(reopened.doc.frontmatter.owner, "alice");

  const tip = service.ensureWorkflowMirror("alice", service.tip());
  const still = service.get(id);
  assert.equal(still.frontmatter.status, "Open");
  assert.equal(service.tip(), tip);

  const sealed = service.event("alice", id, "complete", service.tip());
  assert.equal(sealed.doc.frontmatter.close_reason, "Success");
  // 4.0.0: Closed is final — no two-step reseal. Deliver by closing with
  // communicate from Open instead.
  const reopened2 = service.event("alice", id, "unsatisfactory", service.tip());
  assert.equal(reopened2.doc.frontmatter.status, "Open");
  const auth = service.event("alice", id, "communicate", service.tip());
  assert.equal(auth.doc.frontmatter.close_reason, "Authoritative");
});
