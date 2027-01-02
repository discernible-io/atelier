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

test("teaching: communicate from Open is a peer close; from Closed it teaches finality", () => {
  // 4.0.0 (shore-ramp-awoke): communicate is a peer closing event from Open.
  assertWorkEventTransition("communicate", fm({ status: "Open" }));
  // From Closed it is rejected with the finality teaching message.
  assert.throws(
    () =>
      assertWorkEventTransition(
        "communicate",
        fm({ status: "Closed", close_reason: "Succeeded" }),
      ),
    (e: unknown) =>
      e instanceof GateError &&
      e.code === "invalid_event" &&
      /communicate closes from Open/.test(e.message) &&
      /reopen via unsatisfactory/.test(e.message),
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

test("teaching: success on Closed names Open requirement", () => {
  assert.throws(
    () =>
      assertWorkEventTransition(
        "success",
        fm({ status: "Closed", close_reason: "Succeeded" }),
      ),
    (e: unknown) =>
      e instanceof GateError &&
      e.code === "invalid_event" &&
      /success requires Open/.test(e.message) &&
      /Closed\/Succeeded/.test(e.message),
  );
});

test("teams may unsatisfactory from Communicated; WORKFLOW may not", () => {
  assert.doesNotThrow(() =>
    assertWorkEventTransition(
      "unsatisfactory",
      fm({
        kind: "team",
        status: "Closed",
        close_reason: "Communicated",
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
          close_reason: "Communicated",
        }),
      ),
    (e: unknown) =>
      e instanceof GateError &&
      e.code === "invalid_event" &&
      /kind:work or kind:team/.test(e.message),
  );
});
