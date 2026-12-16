/**
 * Phase 3 — multi-piece /v1/batch acceptance tests.
 * Maps to the plan's threat model: per-op gates on evolving per-target state
 * (T1), cross-piece reciprocal rights (T2), membership from store state (T3),
 * bundle caps (T4), per-target if_match (T5), canonical-signature binding of
 * op targets (T6), id routing (T7).
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";
import { authConfigFromParts } from "../src/auth/users.js";
import { canonicalRequest } from "../src/docs/filesign.js";
import { GitStore } from "../src/git/store.js";
import { AtelierService } from "../src/service.js";
import { GateError } from "../src/types.js";

let tmpRoot: string;

function setup(users = ["alice", "bob"]) {
  const tmp = fs.mkdtempSync(path.join(tmpRoot, "multipiece-"));
  const store = new GitStore({
    bareDir: path.join(tmp, "canonical.git"),
    workTree: path.join(tmp, "worktree"),
  });
  store.initIfNeeded();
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
  return { store, service, auth };
}

afterEach(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  tmpRoot = "";
});

function freshRoot() {
  if (!tmpRoot) tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "multi-root-"));
}

function expectError(fn: () => unknown, code: string, status?: number): void {
  try {
    fn();
    assert.fail(`expected GateError ${code}`);
  } catch (e) {
    assert.ok(e instanceof GateError, `expected GateError, got ${String(e)}`);
    assert.equal(e.code, code);
    if (status !== undefined) assert.equal(e.status, status);
  }
}

function createOwned(
  service: AtelierService,
  actor: string,
  summary: string,
): string {
  const out = service.createWork(actor, {
    beneficiary: actor,
    team: "atelier",
    summary,
    successCriteria: "sc",
    base_sha: service.tip(),
  });
  const id = out.doc.frontmatter.id;
  service.claim(actor, id, "2099-01-01", service.tip());
  return id;
}

// --- The canonical packaged flow --------------------------------------------

test("multi-piece: create + claim the new piece + patch ANOTHER owned piece = ONE commit", () => {
  freshRoot();
  const { service } = setup();
  const other = createOwned(service, "alice", "existing work");
  const tipBefore = service.tip();

  const out = service.batch(
    "alice",
    {
      ops: [
        {
          op: "create_work",
          fields: {
            beneficiary: "alice",
            summary: "new work",
            successCriteria: "sc",
          } as never,
        },
        { op: "claim", due_date: "2099-02-02" },
        {
          op: "patch",
          id: other,
          fields: { summary: "existing work (updated)" } as never,
        },
      ],
    },
    service.tip(),
  );

  // One commit for the whole bundle.
  const commits = service.repo.logCommits({ maxCommits: 2 });
  assert.equal(commits[0].sha, out.sha);
  assert.equal(commits[1].sha, tipBefore, "no intermediate commit");
  assert.match(
    commits[0].message.split("\n")[0],
    /transact create_work\+claim\+patch@/,
  );
  // applied[] carries the explicit-target suffix.
  assert.deepEqual(out.applied.slice(0, 2), ["create_work", "claim"]);
  assert.match(out.applied[2], /^patch@/);
  assert.ok(out.applied[2].endsWith(other));
  // Both pieces touched; the other piece actually changed.
  assert.ok(out.touched && out.touched.length === 2);
  assert.equal(service.get(other).body.summary, "existing work (updated)");
  const primary = service.get(out.doc.frontmatter.id);
  assert.equal(primary.frontmatter.owner, "alice");
});

test("multi-piece without create: every op carries its target id (patch A + complete B)", () => {
  freshRoot();
  const { service } = setup();
  const a = createOwned(service, "alice", "piece A");
  const b = createOwned(service, "alice", "piece B");

  const out = service.batch(
    "alice",
    {
      ops: [
        { op: "patch", id: a, fields: { summary: "A patched" } as never },
        { op: "event", id: b, type: "complete" },
      ],
    },
    service.tip(),
  );

  assert.equal(service.get(a).body.summary, "A patched");
  assert.equal(service.get(b).frontmatter.status, "Closed");
  // The first op's target IS the primary (no suffix); later explicit
  // targets carry the @id suffix.
  assert.deepEqual(out.applied, ["patch", `event:complete@${b}`]);
  const commits = service.repo.logCommits({ maxCommits: 1 });
  assert.match(
    commits[0].message.split("\n")[0],
    new RegExp(`transact patch\\+event:complete@${b}`),
  );
});

// --- T1: per-op gates against evolving per-target state ---------------------

test("T1: an op on piece B is gated by B's OWN state, not the primary's", () => {
  freshRoot();
  const { service } = setup();
  const b = createOwned(service, "alice", "owned B");
  // Legal bundle: the primary is created+claimed while B is independently
  // completed — each op evaluated against ITS target's state.
  const out = service.batch(
    "alice",
    {
      ops: [
        {
          op: "create_work",
          fields: {
            beneficiary: "alice",
            summary: "new primary",
            successCriteria: "sc",
          } as never,
        },
        { op: "claim", due_date: "2099-02-02" },
        { op: "event", id: b, type: "complete" },
      ],
    },
    service.tip(),
  );
  assert.ok(out.applied.includes(`event:complete@${b}`));
  assert.equal(service.get(b).frontmatter.status, "Closed");
  assert.equal(out.doc.frontmatter.owner, "alice");
  // A later bundle cannot claim the now-Closed B (S1, per-target).
  expectError(
    () =>
      service.batch(
        "alice",
        {
          ops: [{ op: "claim", id: b, due_date: "2099-03-03" }],
        },
        service.tip(),
      ),
    "invalid_piece",
    400,
  );
});

test("T1/S1: claim after complete on the same target rejected; nothing lands", () => {
  freshRoot();
  const { service } = setup();
  const b = createOwned(service, "alice", "B");
  const tipBefore = service.tip();
  expectError(
    () =>
      service.batch(
        "alice",
        {
          ops: [
            { op: "event", id: b, type: "complete" },
            { op: "claim", id: b, due_date: "2099-03-03" },
          ],
        },
        service.tip(),
      ),
    "invalid_piece",
    400,
  );
  assert.equal(service.tip(), tipBefore);
  assert.equal(service.get(b).frontmatter.status, "Open");
});

// --- T2: cross-piece reciprocal rights --------------------------------------

test("T2: duplicate in a bundle respects the target's ownership", () => {
  freshRoot();
  const { service } = setup();
  const aliceOwned = createOwned(service, "alice", "alice's piece");
  const dup = createOwned(service, "alice", "dup candidate");
  const tipBefore = service.tip();
  // bob duplicating into alice's OWNED target inside a bundle → rejected.
  expectError(
    () =>
      service.batch(
        "bob",
        {
          ops: [
            {
              op: "event",
              id: dup,
              type: "duplicate",
              duplicate_of: aliceOwned,
            },
          ],
        },
        service.tip(),
      ),
    "not_owner",
    403,
  );
  assert.equal(service.tip(), tipBefore, "rejected bundle committed nothing");
  // Unowned target → reciprocal carve-out allows it; link lands on target.
  const unowned = service.createWork("bob", {
    beneficiary: "bob",
    team: "atelier",
    summary: "unowned target",
    successCriteria: "sc",
    base_sha: service.tip(),
  });
  const out = service.batch(
    "alice",
    {
      ops: [
        {
          op: "event",
          id: dup,
          type: "duplicate",
          duplicate_of: unowned.doc.frontmatter.id,
        },
      ],
    },
    service.tip(),
  );
  assert.equal(
    service
      .get(unowned.doc.frontmatter.id)
      .body.links.includes("duplicated_by"),
    true,
  );
  assert.equal(out.doc.frontmatter.close_reason, "Duplicated");
});

// --- T3: membership read from store state under the lock --------------------

test("T3: team-scoped claiming in a bundle — non-member rejected", () => {
  freshRoot();
  const { service } = setup(["alice", "bob"]);
  const team = service.createTeam("alice", {
    name: "builders",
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
  const tipBefore = service.tip();
  expectError(
    () =>
      service.batch(
        "bob",
        {
          ops: [
            {
              op: "patch",
              id: work.doc.frontmatter.id,
              fields: { summary: "sneak" } as never,
            },
          ],
        },
        service.tip(),
      ),
    "not_owner",
    403,
  );
  expectError(
    () =>
      service.batch(
        "bob",
        {
          ops: [
            {
              op: "claim",
              id: work.doc.frontmatter.id,
              due_date: "2099-01-01",
            },
          ],
        },
        service.tip(),
      ),
    "not_team_member",
    403,
  );
  assert.equal(service.tip(), tipBefore);
});

// --- T4: bundle caps ---------------------------------------------------------

test("T4: op cap (33 ops → 400) and piece cap (17 targets → 400)", () => {
  freshRoot();
  const { service } = setup();
  const manyOps = Array.from({ length: 33 }, (_, i) => ({
    op: "create_work" as const,
    fields: {
      beneficiary: "alice",
      summary: `w${i}`,
      successCriteria: "sc",
    } as never,
  }));
  expectError(
    () => service.batch("alice", { ops: manyOps }, service.tip()),
    "invalid_field",
    400,
  );
  // Piece cap: 17 distinct targets.
  const ids: string[] = [];
  for (let i = 0; i < 17; i++) ids.push(createOwned(service, "alice", `p${i}`));
  expectError(
    () =>
      service.batch(
        "alice",
        {
          ops: ids.map((id) => ({
            op: "patch" as const,
            id,
            fields: { time: null } as never,
          })),
        },
        service.tip(),
      ),
    "invalid_field",
    400,
  );
});

// --- T5: per-target if_match -------------------------------------------------

test("T5: stale if_match on an op target rejected (409 stale_content)", () => {
  freshRoot();
  const { service } = setup();
  const b = createOwned(service, "alice", "B");
  const staleRev = service.rev(b) as string;
  // Move B forward so the echoed rev is stale.
  service.patch("alice", {
    id: b,
    base_sha: service.tip(),
    summary: "B moved on",
  });
  expectError(
    () =>
      service.batch(
        "alice",
        {
          ops: [
            {
              op: "patch",
              id: b,
              if_match: staleRev,
              fields: { summary: "clobber?" } as never,
            },
          ],
        },
        service.tip(),
      ),
    "stale_content",
    409,
  );
  assert.equal(service.get(b).body.summary, "B moved on");
});

test("T5: if_match on a piece created in the same bundle rejected (400)", () => {
  freshRoot();
  const { service } = setup();
  expectError(
    () =>
      service.batch(
        "alice",
        {
          ops: [
            {
              op: "create_work",
              fields: {
                beneficiary: "alice",
                summary: "s",
                successCriteria: "sc",
              } as never,
            },
            // Targets the created piece (no id) — it has no content revision
            // yet, so an op-level if_match is meaningless.
            {
              op: "claim",
              due_date: "2099-01-01",
              if_match: "abc123def456",
            },
          ],
        },
        service.tip(),
      ),
    "invalid_field",
    400,
  );
});

// --- T6: canonical request binds op targets ---------------------------------

test("T6: canonical transact request includes every op target id", () => {
  const body = {
    ops: [
      {
        op: "patch",
        id: "fix-red-pond",
        fields: { summary: "s" },
      },
      { op: "event", id: "close-blue-bay", type: "complete" },
    ],
    base_sha: "deadbeef",
  };
  const canonical = canonicalRequest("transact", body as never);
  assert.ok(canonical.includes("fix-red-pond"), canonical);
  assert.ok(canonical.includes("close-blue-bay"), canonical);
  // Any tampering of an op changes the canonical bytes → hash mismatch →
  // INVALID_SIGNATURE at verify time (filesign-encoding tests cover the
  // verification mechanics; here we pin that targets are INSIDE the bytes).
});

// --- T7: id routing ----------------------------------------------------------

test("T7: op id under a body-pinned batch id → teaching error (no silent retarget)", () => {
  freshRoot();
  const { service } = setup();
  const a = createOwned(service, "alice", "A");
  const b = createOwned(service, "alice", "B");
  expectError(
    () =>
      service.batch(
        "alice",
        {
          id: a,
          ops: [{ op: "patch", id: b, fields: { summary: "x" } as never }],
        },
        service.tip(),
      ),
    "invalid_piece",
    400,
  );
  // Same id as the body is fine (legacy single-piece shape).
  const out = service.batch(
    "alice",
    {
      id: a,
      ops: [{ op: "patch", id: a, fields: { summary: "A2" } as never }],
    },
    service.tip(),
  );
  assert.deepEqual(out.applied, ["patch"]);
  assert.equal(
    out.touched,
    undefined,
    "single-piece bundles keep legacy shape",
  );
  assert.equal(service.get(b).body.summary, "B");
});
