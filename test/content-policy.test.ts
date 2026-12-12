import assert from "node:assert/strict";
import { test } from "node:test";
import { renderPiece } from "../src/docs/parse.js";
import {
  isAllowedAgentPath,
  validateAgentPath,
} from "../src/git/content-policy.js";
import {
  assertFrontmatterProvenance,
  assertPromotedBody,
} from "../src/git/store.js";
import type { Frontmatter } from "../src/types.js";
import { GateError } from "../src/types.js";

test("allowed agent paths", () => {
  assert.equal(isAllowedAgentPath("work/abc.md"), true);
  assert.equal(isAllowedAgentPath("teams/t.md"), true);
  assert.equal(isAllowedAgentPath("meta/workflow.md"), false);
  assert.equal(isAllowedAgentPath("payload.sh"), false);
  assert.equal(isAllowedAgentPath("work/../etc/passwd.md"), false);
  assert.equal(validateAgentPath("README.md").ok, false);
});

function fm(partial: Partial<Frontmatter>): Frontmatter {
  return {
    id: "1",
    kind: "work",
    status: "Open",
    close_reason: null,
    rodit_id: "alice",
    owner: "alice",
    beneficiary: "alice",
    team: "t",
    due_date: "2099-01-01",
    time: null,
    approved_by: null,
    inspired_by: null,
    duplicate_of: null,
    peer_card: false,
    events: [{ at: "2020-01-01T00:00:00.000Z", by: "alice", type: "create" }],
    ...partial,
  };
}

test("frontmatter provenance rejects forged approved_by", () => {
  assert.throws(
    () =>
      assertFrontmatterProvenance(
        "bob",
        fm({
          rodit_id: "bob",
          owner: "bob",
          approved_by: "alice",
          events: [
            { at: "2020-01-01T00:00:00.000Z", by: "bob", type: "create" },
          ],
        }),
        null,
      ),
    (e: unknown) => e instanceof GateError && e.code === "forbidden",
  );
});

test("frontmatter provenance allows self-owned new doc", () => {
  assert.doesNotThrow(() =>
    assertFrontmatterProvenance(
      "bob",
      fm({
        rodit_id: "bob",
        owner: "bob",
        beneficiary: "bob",
        events: [{ at: "2020-01-01T00:00:00.000Z", by: "bob", type: "create" }],
      }),
      null,
    ),
  );
});

function pieceMd(partial: Partial<Frontmatter>, links = ""): string {
  return renderPiece(fm(partial), {
    summary: "s",
    successCriteria: "c",
    notes: "n",
    links,
  });
}

test("promoted body rejects rewriting another owner's notes", () => {
  const base = pieceMd({ owner: "alice", rodit_id: "alice" }, "");
  // renderPiece inserts a blank line after ## Notes — rebuild, don't string-hack.
  const next = renderPiece(fm({ owner: "alice", rodit_id: "alice" }), {
    summary: "s",
    successCriteria: "c",
    notes: "forged by bob",
    links: "",
  });
  assert.throws(
    () => assertPromotedBody("bob", "work/x.md", next, base),
    (e: unknown) => e instanceof GateError && e.code === "forbidden",
  );
});

test("promoted body allows team self-join member line only", () => {
  const base = pieceMd(
    { id: "team-a", kind: "team", owner: "alice", rodit_id: "alice" },
    "- member: alice",
  );
  const next = pieceMd(
    { id: "team-a", kind: "team", owner: "alice", rodit_id: "alice" },
    "- member: alice\n- member: bob",
  );
  assert.doesNotThrow(() =>
    assertPromotedBody("bob", "teams/team-a.md", next, base),
  );
  const forgedNotes = renderPiece(
    fm({ id: "team-a", kind: "team", owner: "alice", rodit_id: "alice" }),
    {
      summary: "s",
      successCriteria: "c",
      notes: "hacked",
      links: "- member: alice\n- member: bob",
    },
  );
  assert.throws(
    () => assertPromotedBody("bob", "teams/team-a.md", forgedNotes, base),
    (e: unknown) => e instanceof GateError && e.code === "forbidden",
  );
});
