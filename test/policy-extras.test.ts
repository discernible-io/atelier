import assert from "node:assert/strict";
import { test } from "node:test";
import { authConfigFromParts } from "../src/auth/users.js";
import {
  beneficiaryNamesActor,
  resolveBeneficiaryActor,
} from "../src/policy/beneficiary.js";
import { duplicateCreateWarnings } from "../src/policy/duplicates.js";
import {
  isPlannedOverdue,
  peerCardIdMismatchWarning,
  staleClaimWarning,
} from "../src/policy/rules.js";
import type { AtelierPiece, Frontmatter } from "../src/types.js";

function fm(partial: Partial<Frontmatter>): Frontmatter {
  return {
    id: "a",
    kind: "work",
    status: "Open",
    close_reason: null,
    rodit_id: "alice",
    owner: "",
    beneficiary: "alice",
    team: "t",
    due_date: null,
    time: null,
    approved_by: null,
    inspired_by: null,
    duplicate_of: null,
    peer_card: false,
    events: [],
    ...partial,
  };
}

function piece(
  id: string,
  partial: Partial<Frontmatter>,
  summary: string,
): AtelierPiece {
  return {
    path: `work/${id}.md`,
    frontmatter: fm({ id, ...partial }),
    body: { summary, successCriteria: "x", notes: "", links: "" },
    raw: "",
  };
}

test("duplicateCreateWarnings matches same normalized summary on team", () => {
  const existing = [
    piece("dup-1", { team: "atelier", status: "Open" }, "[infra] Fix nginx"),
  ];
  const w = duplicateCreateWarnings(existing, "atelier", "[infra] fix nginx");
  assert.deepEqual(w, ["possible_duplicate_open:dup-1"]);
});

test("resolveBeneficiaryActor from parenthetical suffix", () => {
  const auth = authConfigFromParts({ users: ["alice", "bob"] });
  assert.equal(resolveBeneficiaryActor("Hermes (alice)", auth), "alice");
  assert.equal(resolveBeneficiaryActor("bob", auth), "bob");
  assert.equal(resolveBeneficiaryActor("Random Name", auth), undefined);
});

test("beneficiaryNamesActor matches owner nickname / id only", () => {
  const auth = authConfigFromParts({ users: ["alice", "bob"] });
  assert.equal(beneficiaryNamesActor("Alice (alice)", "alice", auth), true);
  assert.equal(beneficiaryNamesActor("alice", "alice", auth), true);
  assert.equal(beneficiaryNamesActor("Bob (bob)", "alice", auth), false);
  assert.equal(beneficiaryNamesActor("Customer X", "alice", auth), false);
});

test("isPlannedOverdue is unowned open with past due", () => {
  assert.equal(
    isPlannedOverdue(fm({ owner: "", due_date: "2020-01-01" }), "2026-01-01"),
    true,
  );
  assert.equal(
    isPlannedOverdue(
      fm({ owner: "alice", due_date: "2020-01-01" }),
      "2026-01-01",
    ),
    false,
  );
});

test("staleClaimWarning after 14d without owner activity", () => {
  const old = new Date(Date.now() - 20 * 86_400_000).toISOString();
  const fmStale = fm({
    owner: "alice",
    due_date: "2099-01-01",
    events: [{ at: old, by: "alice", type: "create" }],
  });
  assert.deepEqual(staleClaimWarning(fmStale, [], 14), ["stale_claim"]);
});

test("peerCardIdMismatchWarning for actor-prefixed id without flag", () => {
  assert.deepEqual(
    peerCardIdMismatchWarning(
      fm({ id: "alice-plum-ocean", owner: "alice", peer_card: false }),
    ),
    ["actor_prefixed_id_without_peer_card"],
  );
  assert.deepEqual(
    peerCardIdMismatchWarning(
      fm({ id: "alice-plum-ocean", owner: "alice", peer_card: true }),
    ),
    [],
  );
  assert.deepEqual(
    peerCardIdMismatchWarning(
      fm({ id: "plum-ocean-hazel", owner: "alice", peer_card: false }),
    ),
    [],
  );
});
