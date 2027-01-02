import assert from "node:assert/strict";
import { test } from "node:test";
import {
  evaluateReceiveBatch,
  parsePreReceiveStdin,
} from "../src/git/pre-receive-policy.js";
import {
  assertAntiZombie,
  assertApprovedByActor,
  assertCanAct,
  assertFireableEventType,
  closedEditWarning,
  isActive,
  isBacklog,
  isOverdue,
  overdueWarning,
} from "../src/policy/rules.js";
import { WORKFLOW_SPEC, checkWorkflowDrift } from "../src/policy/workflow.js";
import type { AtelierPiece, Frontmatter } from "../src/types.js";
import { GateError } from "../src/types.js";

function fm(partial: Partial<Frontmatter>): Frontmatter {
  return {
    id: "1",
    kind: "work",
    status: "Open",
    close_reason: null,
    rodit_id: partial.rodit_id ?? partial.owner ?? "alice",
    owner: "",
    beneficiary: "alice",
    team: "t",
    due_date: null,
    time: null,
    scope: null,
    approved_by: null,
    inspired_by: null,
    duplicate_of: null,
    peer_card: false,
    events: [],
    ...partial,
  };
}

function doc(partial: Partial<Frontmatter>): AtelierPiece {
  return {
    path: "work/1.md",
    frontmatter: fm(partial),
    body: { summary: "", successCriteria: "", notes: "", links: "" },
    raw: "",
  };
}

test("anti-zombie requires due_date when owned", () => {
  assert.throws(
    () => assertAntiZombie(fm({ owner: "alice", due_date: null })),
    (e: unknown) =>
      e instanceof GateError && e.code === "due_date_required_when_owned",
  );
  assert.doesNotThrow(() =>
    assertAntiZombie(fm({ owner: "alice", due_date: "2099-01-01" })),
  );
});

test("optional time must be HH:MM 24h when set", () => {
  assert.doesNotThrow(() =>
    assertAntiZombie(
      fm({ owner: "alice", due_date: "2099-01-01", time: null }),
    ),
  );
  assert.doesNotThrow(() =>
    assertAntiZombie(
      fm({ owner: "alice", due_date: "2099-01-01", time: "09:30" }),
    ),
  );
  assert.doesNotThrow(() =>
    assertAntiZombie(
      fm({ owner: "alice", due_date: "2099-01-01", time: "23:59" }),
    ),
  );
  assert.throws(
    () =>
      assertAntiZombie(
        fm({ owner: "alice", due_date: "2099-01-01", time: "9:30" }),
      ),
    (e: unknown) => e instanceof GateError && e.code === "invalid_time",
  );
  assert.throws(
    () =>
      assertAntiZombie(
        fm({ owner: "alice", due_date: "2099-01-01", time: "24:00" }),
      ),
    (e: unknown) => e instanceof GateError && e.code === "invalid_time",
  );
  assert.throws(
    () =>
      assertAntiZombie(
        fm({ owner: "alice", due_date: "2099-01-01", time: "12:60" }),
      ),
    (e: unknown) => e instanceof GateError && e.code === "invalid_time",
  );
});

test("2.6.0 scope: string ok, empty clears, non-string/oversized → invalid_scope", () => {
  assert.doesNotThrow(() =>
    assertAntiZombie(
      fm({ owner: "alice", due_date: "2099-01-01", scope: "D1-lane" }),
    ),
  );
  assert.doesNotThrow(() =>
    assertAntiZombie(fm({ owner: "alice", due_date: "2099-01-01", scope: "" })),
  );
  // @ts-expect-error non-string scope must be rejected
  assert.throws(
    () =>
      assertAntiZombie(
        fm({ owner: "alice", due_date: "2099-01-01", scope: 7 }),
      ),
    (e: unknown) => e instanceof GateError && e.code === "invalid_scope",
  );
  assert.throws(
    () =>
      assertAntiZombie(
        fm({ owner: "alice", due_date: "2099-01-01", scope: "x".repeat(201) }),
      ),
    (e: unknown) => e instanceof GateError && e.code === "invalid_scope",
  );
});

test("views helpers", () => {
  assert.equal(isBacklog(fm({})), true);
  assert.equal(isActive(fm({ owner: "a", due_date: "2099-01-01" })), true);
  assert.equal(
    isOverdue(fm({ owner: "a", due_date: "2000-01-01" }), "2020-01-01"),
    true,
  );
  assert.deepEqual(
    overdueWarning(fm({ owner: "a", due_date: "2000-01-01" }), "2020-01-01"),
    ["overdue_active"],
  );
  assert.deepEqual(
    closedEditWarning(fm({ status: "Closed", close_reason: "Abandoned" })),
    ["edit_while_closed_discouraged"],
  );
});

test("claim/edit authz", () => {
  assert.doesNotThrow(() => assertCanAct("alice", doc({}), "claim_self"));
  assert.doesNotThrow(() =>
    assertCanAct("alice", doc({ owner: "bob" }), "claim_self"),
  );
  assert.doesNotThrow(() =>
    assertCanAct("alice", doc({ owner: "team1" }), "claim_self"),
  );
  assert.throws(() => assertCanAct("alice", doc({ owner: "bob" }), "edit"));
  assert.doesNotThrow(() => assertCanAct("bob", doc({ owner: "bob" }), "edit"));
  assert.doesNotThrow(() =>
    assertCanAct(
      "alice",
      doc({ owner: "bob", user: "alice" }),
      "event_unsatisfactory",
    ),
  );
});

test("fireable event types reject unknown names", () => {
  assert.doesNotThrow(() => assertFireableEventType("success"));
  assert.doesNotThrow(() => assertFireableEventType("complete"));
  assert.throws(
    () => assertFireableEventType("bogus"),
    (e: unknown) =>
      e instanceof GateError &&
      e.code === "invalid_event" &&
      /unknown event type/.test(e.message),
  );
  assert.throws(
    () => assertFireableEventType("create"),
    (e: unknown) =>
      e instanceof GateError &&
      e.code === "invalid_event" &&
      /piece creation only/.test(e.message),
  );
});

test("approved_by must be acting actor id", () => {
  assert.doesNotThrow(() => assertApprovedByActor("alice", "alice"));
  assert.doesNotThrow(() => assertApprovedByActor("alice", null));
  assert.throws(
    () => assertApprovedByActor("alice", "bob"),
    (e: unknown) => e instanceof GateError && e.code === "forbidden",
  );
});

test("workflow drift detects missing statuses", () => {
  const bad = checkWorkflowDrift("nothing useful");
  assert.ok(bad.some((f) => f.severity === "error"));
  const good = checkWorkflowDrift(
    [
      ...WORKFLOW_SPEC.statuses,
      ...WORKFLOW_SPEC.close_reasons,
      ...WORKFLOW_SPEC.events,
      ...WORKFLOW_SPEC.transitions.map((t) => `Transition: ${t}`),
      "Active = Open + owner + due_date",
      "Backlog = Open + empty owner",
      "unsatisfactory may be fired by the owner, the beneficiary, or the actor resolved from beneficiary",
      "an event that changes the owner is recorded as handover",
      "```mermaid",
      "Subscriptions decide who is told",
      "Push is a signed best-effort wake",
    ].join("\n"),
  );
  assert.equal(good.filter((f) => f.severity === "error").length, 0);
});

test("pre-receive policy blocks main without matching gate push token", () => {
  const updates = parsePreReceiveStdin("aaa bbb refs/heads/main\n");
  const denied = evaluateReceiveBatch(updates, {});
  assert.equal(denied.ok, false);
  // Env ATELIER_GATE must not authorize main pushes.
  const envGateIgnored = evaluateReceiveBatch(updates, { ATELIER_GATE: "1" });
  assert.equal(envGateIgnored.ok, false);
  // File presence alone (legacy) is not enough without matching env token.
  const fileOnly = evaluateReceiveBatch(updates, {
    gateAllowToken: "tok-a",
  });
  assert.equal(fileOnly.ok, false);
  const mismatch = evaluateReceiveBatch(updates, {
    gateAllowToken: "tok-a",
    ATELIER_GATE_PUSH_TOKEN: "tok-b",
  });
  assert.equal(mismatch.ok, false);
  const allowed = evaluateReceiveBatch(updates, {
    gateAllowToken: "tok-a",
    ATELIER_GATE_PUSH_TOKEN: "tok-a",
  });
  assert.equal(allowed.ok, true);
  // Matching token must not authorize non-main refs.
  const tagDenied = evaluateReceiveBatch(
    parsePreReceiveStdin("aaa bbb refs/tags/v1\n"),
    { gateAllowToken: "tok-a", ATELIER_GATE_PUSH_TOKEN: "tok-a" },
  );
  assert.equal(tagDenied.ok, false);
});

test("pre-receive denies agent refs", () => {
  const updates = parsePreReceiveStdin(
    "0000000000000000000000000000000000000000 abc refs/heads/agent/alice/idea\n",
  );
  const denied = evaluateReceiveBatch(updates, {
    ATELIER_ACTOR: "alice",
    ATELIER_USERS: "alice,bob",
  });
  assert.equal(denied.ok, false);
  assert.match(denied.ok ? "" : denied.message, /only main via gate/);
  // Matching gate token still does not authorize non-main refs.
  const tokenDenied = evaluateReceiveBatch(updates, {
    gateAllowToken: "tok-a",
    ATELIER_GATE_PUSH_TOKEN: "tok-a",
  });
  assert.equal(tokenDenied.ok, false);
  assert.match(tokenDenied.ok ? "" : tokenDenied.message, /only main via gate/);
});
