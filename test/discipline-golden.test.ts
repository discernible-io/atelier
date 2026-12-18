/**
 * Phase 0 golden tests — pin the ownership/transition discipline BEFORE any
 * refactor (plan: single-lock merge, multi-piece batch). Every invariant here
 * must hold unchanged after each phase:
 *   per-op permission checks, evaluated against evolving state, whole-bundle
 *   CAS, all-or-nothing application, provenance asserts.
 *
 * Golden matrix:
 *  - Ownership: owner-gated edit/events; claim-self incl. takeover; team scoping.
 *  - Transitions: claim⇒Open, complete/communicate/unsatisfactory preconditions,
 *    duplicate_of required, duplicate never reopens, reciprocal link rights.
 *  - CAS: base_sha required, stale → 409, failed bundle leaves NO commit.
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

function setup(users = ["alice", "bob"]) {
  const tmp = fs.mkdtempSync(path.join(tmpRoot, "golden-"));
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
  if (!tmpRoot)
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "golden-root-"));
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

// --- Ownership matrix -------------------------------------------------------

test("golden: non-owner cannot patch another's piece", () => {
  freshRoot();
  const { service } = setup();
  const work = service.createWork("alice", {
    beneficiary: "alice",
    team: "atelier",
    summary: "s",
    successCriteria: "sc",
    base_sha: service.tip(),
  });
  service.claim("alice", work.doc.frontmatter.id, "2099-01-01", service.tip());
  expectError(
    () =>
      service.patch("bob", {
        id: work.doc.frontmatter.id,
        base_sha: service.tip(),
        summary: "hijacked",
      }),
    "not_owner",
    403,
  );
});

test("golden: non-owner cannot fire owner events (complete)", () => {
  freshRoot();
  const { service } = setup();
  const work = service.createWork("alice", {
    beneficiary: "alice",
    team: "atelier",
    summary: "s",
    successCriteria: "sc",
    base_sha: service.tip(),
  });
  service.claim("alice", work.doc.frontmatter.id, "2099-01-01", service.tip());
  expectError(
    () =>
      service.event("bob", work.doc.frontmatter.id, "complete", service.tip()),
    "not_owner",
    403,
  );
});

test("golden: takeover of an owned piece is legal (claim-self) and lands", () => {
  freshRoot();
  const { service } = setup();
  const work = service.createWork("alice", {
    beneficiary: "alice",
    team: "atelier",
    summary: "s",
    successCriteria: "sc",
    base_sha: service.tip(),
  });
  service.claim("alice", work.doc.frontmatter.id, "2099-01-01", service.tip());
  const id = work.doc.frontmatter.id;
  const out = service.claim("bob", id, "2099-02-02", service.tip());
  assert.equal(out.doc.frontmatter.owner, "bob");
  // Handover is recorded in events (the thread stays with the former owner).
  const types = out.doc.frontmatter.events.map((e) => e.type);
  assert.ok(types.includes("handover"), types.join(","));
});

test("golden: team-scoped claiming — non-member cannot claim", () => {
  freshRoot();
  const { service } = setup(["alice", "bob"]);
  const team = service.createTeam("alice", {
    name: "builders",
    beneficiary: "alice",
    summary: "team s",
    successCriteria: "team sc",
    base_sha: service.tip(),
  });
  const teamId = team.doc.frontmatter.id;
  const work = service.createWork("alice", {
    beneficiary: "alice",
    team: teamId,
    summary: "s",
    successCriteria: "sc",
    base_sha: service.tip(),
  });
  expectError(
    () =>
      service.claim(
        "bob",
        work.doc.frontmatter.id,
        "2099-01-01",
        service.tip(),
      ),
    "not_team_member",
    403,
  );
  // Joining is self-service and unblocks the claim (join-then-claim).
  service.joinTeam("bob", teamId, service.tip());
  const out = service.claim(
    "bob",
    work.doc.frontmatter.id,
    "2099-01-01",
    service.tip(),
  );
  assert.equal(out.doc.frontmatter.owner, "bob");
});

test("golden: unowned pieces may only be claimed — plain patch rejected", () => {
  freshRoot();
  const { service } = setup();
  const work = service.createWork("alice", {
    beneficiary: "alice",
    team: "atelier",
    summary: "s",
    successCriteria: "sc",
    base_sha: service.tip(),
  });
  expectError(
    () =>
      service.patch("bob", {
        id: work.doc.frontmatter.id,
        base_sha: service.tip(),
        summary: "nope",
      }),
    "not_owner",
    403,
  );
});

// --- Transition matrix ------------------------------------------------------

test("golden: claim requires an Open piece (Closed never re-claims)", () => {
  freshRoot();
  const { service } = setup();
  const out = service.batch(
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
        { op: "claim", due_date: "2099-01-01" },
        { op: "event", type: "complete" },
      ],
    },
    service.tip(),
  );
  const id = out.doc.frontmatter.id;
  expectError(
    () => service.claim("alice", id, "2099-02-02", service.tip()),
    "invalid_piece",
    400,
  );
});

test("golden: complete on an unowned piece rejected (claim first)", () => {
  freshRoot();
  const { service } = setup();
  const work = service.createWork("alice", {
    beneficiary: "alice",
    team: "atelier",
    summary: "s",
    successCriteria: "sc",
    base_sha: service.tip(),
  });
  expectError(
    () =>
      service.event(
        "alice",
        work.doc.frontmatter.id,
        "complete",
        service.tip(),
      ),
    "not_owner",
    403,
  );
});

test("golden: communicate closes from Open; Closed is final (4.0.0)", () => {
  freshRoot();
  const { service } = setup();
  const work = service.createWork("alice", {
    beneficiary: "alice",
    team: "atelier",
    summary: "s",
    successCriteria: "sc",
    base_sha: service.tip(),
  });
  service.claim("alice", work.doc.frontmatter.id, "2099-01-01", service.tip());
  // 4.0.0: Open → communicate is a peer closing event → Closed/Authoritative.
  const closed = service.event(
    "alice",
    work.doc.frontmatter.id,
    "communicate",
    service.tip(),
  );
  assert.equal(closed.doc.frontmatter.status, "Closed");
  assert.equal(closed.doc.frontmatter.close_reason, "Authoritative");
  // Closed is final: the two-step sealing (Success → Authoritative) is gone.
  expectError(
    () =>
      service.event(
        "alice",
        work.doc.frontmatter.id,
        "communicate",
        service.tip(),
      ),
    "invalid_event",
    400,
  );
});

test("golden: unsatisfactory requires a closed state; Duplicated never reopens", () => {
  freshRoot();
  const { service } = setup();
  const work = service.createWork("alice", {
    beneficiary: "alice",
    team: "atelier",
    summary: "s",
    successCriteria: "sc",
    base_sha: service.tip(),
  });
  const id = work.doc.frontmatter.id;
  service.claim("alice", id, "2099-01-01", service.tip());
  // Open → unsatisfactory rejected.
  expectError(
    () => service.event("alice", id, "unsatisfactory", service.tip()),
    "invalid_event",
    400,
  );
  service.event("alice", id, "complete", service.tip());
  // Closed/Success → unsatisfactory reopens (Open).
  const reopened = service.event("alice", id, "unsatisfactory", service.tip());
  assert.equal(reopened.doc.frontmatter.status, "Open");
  // Duplicate into an UNOWNED target (reciprocal-link carve-out: unowned
  // targets accept the link), then Duplicated must never reopen.
  // Events require an owned piece — bob claims his dup first (claim before
  // event, even on your own fresh create).
  const dup = service.createWork("bob", {
    beneficiary: "bob",
    team: "atelier",
    summary: "dup of s",
    successCriteria: "sc",
    base_sha: service.tip(),
  });
  service.claim("bob", dup.doc.frontmatter.id, "2099-01-01", service.tip());
  const target = service.createWork("bob", {
    beneficiary: "bob",
    team: "atelier",
    summary: "unowned dup target",
    successCriteria: "sc",
    base_sha: service.tip(),
  });
  service.event(
    "bob",
    dup.doc.frontmatter.id,
    "duplicate",
    service.tip(),
    target.doc.frontmatter.id,
  );
  assert.equal(
    service.get(target.doc.frontmatter.id).body.links.includes("duplicated_by"),
    true,
    "reciprocal link lands on the target when rights allow",
  );
  expectError(
    () =>
      service.event(
        "bob",
        dup.doc.frontmatter.id,
        "unsatisfactory",
        service.tip(),
      ),
    "invalid_event",
    400,
  );
});

test("golden: duplicate requires duplicate_of and edit rights on the target", () => {
  freshRoot();
  const { service } = setup();
  const work = service.createWork("alice", {
    beneficiary: "alice",
    team: "atelier",
    summary: "s",
    successCriteria: "sc",
    base_sha: service.tip(),
  });
  service.claim("alice", work.doc.frontmatter.id, "2099-01-01", service.tip());
  service.claim("alice", work.doc.frontmatter.id, "2099-01-01", service.tip());
  const dup = service.createWork("bob", {
    beneficiary: "bob",
    team: "atelier",
    summary: "dup",
    successCriteria: "sc",
    base_sha: service.tip(),
  });
  // Events require an owned piece — claim first.
  service.claim("bob", dup.doc.frontmatter.id, "2099-01-01", service.tip());
  expectError(
    () =>
      service.event("bob", dup.doc.frontmatter.id, "duplicate", service.tip()),
    "duplicate_of_required",
  );
  // alice owns the target (claimed above) — bob may not write the
  // reciprocal duplicated_by link there (CC-0005; reciprocal gate reuses
  // the not_owner 403).
  expectError(
    () =>
      service.event(
        "bob",
        dup.doc.frontmatter.id,
        "duplicate",
        service.tip(),
        work.doc.frontmatter.id,
      ),
    "not_owner",
    403,
  );
});

// --- CAS / atomicity --------------------------------------------------------

test("golden: base_sha required and stale tips rejected", () => {
  freshRoot();
  const { service } = setup();
  const tip = service.tip();
  const work = service.createWork("alice", {
    beneficiary: "alice",
    team: "atelier",
    summary: "s",
    successCriteria: "sc",
    base_sha: tip,
  });
  const id = work.doc.frontmatter.id;
  expectError(
    () =>
      service.createWork("bob", {
        beneficiary: "bob",
        team: "atelier",
        summary: "x",
        successCriteria: "sc",
        base_sha: "",
      }),
    "cas_required",
    400,
  );
  // bob's stale tip (pre-create) → 409 with plain-English remedy.
  expectError(
    () => service.claim("bob", id, "2099-01-01", tip),
    "cas_conflict",
    409,
  );
});

test("golden: a failed batch leaves NO commit (all-or-nothing)", () => {
  freshRoot();
  const { service } = setup();
  const tipBefore = service.tip();
  // Later op violates a transition (claim after complete) → whole bundle
  // rejected; the create must NOT land.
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
            { op: "claim", due_date: "2099-01-01" },
            { op: "event", type: "complete" },
            { op: "claim", due_date: "2099-02-02" },
          ],
        },
        service.tip(),
      ),
    "invalid_piece",
    400,
  );
  assert.equal(service.tip(), tipBefore, "tip moved on a rejected bundle");
});

test("golden: failed batch on existing piece leaves the piece untouched", () => {
  freshRoot();
  const { service } = setup();
  const work = service.createWork("alice", {
    beneficiary: "alice",
    team: "atelier",
    summary: "s",
    successCriteria: "sc",
    base_sha: service.tip(),
  });
  service.claim("alice", work.doc.frontmatter.id, "2099-01-01", service.tip());
  const id = work.doc.frontmatter.id;
  const revBefore = service.rev(id);
  const tipBefore = service.tip();
  // Second op violates a transition (communicate after complete closed the
  // piece — Closed is final) → whole bundle rejected; the patch must NOT land.
  expectError(
    () =>
      service.batch(
        "alice",
        {
          id,
          ops: [
            { op: "patch", fields: { summary: "updated" } as never },
            { op: "event", type: "complete" },
            { op: "event", type: "communicate" },
          ],
        },
        service.tip(),
      ),
    "invalid_event",
    400,
  );
  assert.equal(service.tip(), tipBefore);
  assert.equal(service.rev(id), revBefore);
});

test("golden: owner changes are constrained to allowlisted actors", () => {
  freshRoot();
  const { service } = setup();
  const work = service.createWork("alice", {
    beneficiary: "alice",
    team: "atelier",
    summary: "s",
    successCriteria: "sc",
    base_sha: service.tip(),
  });
  service.claim("alice", work.doc.frontmatter.id, "2099-01-01", service.tip());
  expectError(
    () =>
      service.patch("alice", {
        id: work.doc.frontmatter.id,
        base_sha: service.tip(),
        owner: "ghost-not-allowlisted",
      }),
    "unknown_actor",
  );
});
