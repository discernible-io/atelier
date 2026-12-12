import assert from "node:assert/strict";
import { test } from "node:test";
import { assertWorkEventTransition } from "../src/policy/events.js";
import type { Frontmatter } from "../src/types.js";
import { GateError } from "../src/types.js";

function fm(
  partial: Partial<Frontmatter> & Pick<Frontmatter, "status">,
): Frontmatter {
  return {
    id: "x",
    kind: "work",
    close_reason: null,
    rodit_id: "alice",
    owner: "alice",
    beneficiary: "alice",
    team: "atelier",
    due_date: "2099-01-01",
    time: null,
    approved_by: null,
    inspired_by: null,
    duplicate_of: null,
    peer_card: false,
    events: [],
    ...partial,
  };
}

test("teaching: communicate on Open states required state", () => {
  assert.throws(
    () => assertWorkEventTransition("communicate", fm({ status: "Open" })),
    (e: unknown) =>
      e instanceof GateError &&
      e.code === "invalid_event" &&
      /communicate requires Closed\/Success/.test(e.message) &&
      /current: Open/.test(e.message),
  );
});

test("teaching: unsatisfactory on Open names valid sources", () => {
  assert.throws(
    () => assertWorkEventTransition("unsatisfactory", fm({ status: "Open" })),
    (e: unknown) =>
      e instanceof GateError &&
      e.code === "invalid_event" &&
      /unsatisfactory requires/.test(e.message) &&
      /current: Open/.test(e.message),
  );
});

test("teaching: complete on Closed names Open requirement", () => {
  assert.throws(
    () =>
      assertWorkEventTransition(
        "complete",
        fm({ status: "Closed", close_reason: "Success" }),
      ),
    (e: unknown) =>
      e instanceof GateError &&
      e.code === "invalid_event" &&
      /complete requires Open/.test(e.message) &&
      /Closed\/Success/.test(e.message),
  );
});

test("teams may unsatisfactory from Authoritative; WORKFLOW may not", () => {
  assert.doesNotThrow(() =>
    assertWorkEventTransition(
      "unsatisfactory",
      fm({
        kind: "team",
        status: "Closed",
        close_reason: "Authoritative",
      }),
    ),
  );
  assert.throws(
    () =>
      assertWorkEventTransition(
        "unsatisfactory",
        fm({
          kind: "workflow",
          status: "Closed",
          close_reason: "Authoritative",
        }),
      ),
    (e: unknown) =>
      e instanceof GateError &&
      e.code === "invalid_event" &&
      /kind:work or kind:team/.test(e.message),
  );
});
