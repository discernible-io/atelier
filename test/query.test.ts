import assert from "node:assert/strict";
import { test } from "node:test";
import {
  filterAndSortPieces,
  listPiecesPage,
  parseListPiecesQuery,
} from "../src/docs/query.js";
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
    approved_by: null,
    inspired_by: null,
    duplicate_of: null,
    peer_card: false,
    events: [{ at: "2026-01-01T00:00:00.000Z", by: "alice", type: "create" }],
    ...partial,
  };
}

function doc(partial: Partial<Frontmatter>): AtelierPiece {
  const frontmatter = fm(partial);
  return {
    path: `${frontmatter.kind}/${frontmatter.id}.md`,
    frontmatter,
    body: { summary: "", successCriteria: "", notes: "", links: "" },
    raw: "",
  };
}

const sample = [
  doc({
    id: "a",
    owner: "alice",
    team: "platform",
    due_date: "2026-03-01",
    time: "14:00",
    status: "Open",
  }),
  doc({
    id: "b",
    owner: "bob",
    team: "platform",
    due_date: "2026-01-01",
    time: "09:00",
    status: "Closed",
    close_reason: "Succeeded",
    events: [
      { at: "2026-01-01T00:00:00.000Z", by: "bob", type: "create" },
      { at: "2026-02-01T00:00:00.000Z", by: "bob", type: "success" },
    ],
  }),
  doc({
    id: "c",
    owner: "",
    team: "ops",
    due_date: null,
    time: null,
    status: "Open",
  }),
  doc({
    id: "d",
    owner: "alice",
    team: "ops",
    due_date: "2026-02-01",
    time: "09:00",
    status: "Open",
  }),
];

test("parseListPiecesQuery accepts filters and rejects bad enums", () => {
  assert.deepEqual(
    parseListPiecesQuery({
      kind: "work",
      owner: "",
      status: "Open",
      sort: "owner",
      order: "desc",
      event: "complete",
    }),
    {
      kind: "work",
      owner: "",
      status: "Open",
      sort: "owner",
      order: "desc",
      event: "success",
    },
  );
  assert.throws(
    () => parseListPiecesQuery({ sort: "priority" }),
    (e: unknown) => e instanceof GateError && e.code === "invalid_piece",
  );
  assert.throws(
    () => parseListPiecesQuery({ status: "Done" }),
    (e: unknown) => e instanceof GateError && e.code === "invalid_piece",
  );
});

test("parseListPiecesQuery rejects unknown keys (inspired_by) with INVALID_FIELD", () => {
  assert.throws(
    () => parseListPiecesQuery({ inspired_by: "payer-oak-cut", limit: "5" }),
    (e: unknown) => {
      assert.ok(e instanceof GateError);
      assert.equal(e.code, "invalid_field");
      assert.match(e.message, /inspired_by/);
      assert.match(e.message, /allowed:/);
      return true;
    },
  );
});

test("filter by owner / status / team / event", () => {
  assert.deepEqual(
    filterAndSortPieces(sample, { owner: "alice", sort: "id" }).map(
      (d) => d.frontmatter.id,
    ),
    ["a", "d"],
  );
  assert.deepEqual(
    filterAndSortPieces(sample, { owner: "", sort: "id" }).map(
      (d) => d.frontmatter.id,
    ),
    ["c"],
  );
  assert.deepEqual(
    filterAndSortPieces(sample, { status: "Closed", sort: "id" }).map(
      (d) => d.frontmatter.id,
    ),
    ["b"],
  );
  assert.deepEqual(
    filterAndSortPieces(sample, { team: "ops", sort: "id" }).map(
      (d) => d.frontmatter.id,
    ),
    ["c", "d"],
  );
  assert.deepEqual(
    filterAndSortPieces(sample, { event: "complete", sort: "id" }).map(
      (d) => d.frontmatter.id,
    ),
    ["b"],
  );
});

test("default sort is due_date asc with nulls last", () => {
  assert.deepEqual(
    filterAndSortPieces(sample).map((d) => d.frontmatter.id),
    ["b", "d", "a", "c"],
  );
});

test("sort by owner / status / event desc", () => {
  // empty owner sorts last in asc (same rule as null due_date)
  assert.deepEqual(
    filterAndSortPieces(sample, { sort: "owner", order: "asc" }).map(
      (d) => d.frontmatter.id,
    ),
    ["a", "d", "b", "c"],
  );
  // status desc: Open > Closed lexicographically → Open first
  assert.deepEqual(
    filterAndSortPieces(sample, {
      kind: "work",
      sort: "status",
      order: "desc",
    }).map((d) => d.frontmatter.id),
    ["a", "c", "d", "b"],
  );
  assert.deepEqual(
    filterAndSortPieces(sample, { sort: "event", order: "desc" }).map(
      (d) => d.frontmatter.id,
    ),
    ["b", "a", "c", "d"],
  );
});

test("due_before / due_after", () => {
  assert.deepEqual(
    filterAndSortPieces(sample, {
      due_before: "2026-02-01",
      sort: "due_date",
    }).map((d) => d.frontmatter.id),
    ["b", "d"],
  );
  assert.deepEqual(
    filterAndSortPieces(sample, {
      due_after: "2026-02-01",
      sort: "due_date",
    }).map((d) => d.frontmatter.id),
    ["d", "a"],
  );
});

test("peer_card filter", () => {
  const withCards = [
    ...sample,
    doc({ id: "alice-plum-ocean", owner: "alice", peer_card: true }),
    doc({ id: "plain", owner: "bob", peer_card: false }),
  ];
  assert.deepEqual(
    filterAndSortPieces(withCards, { peer_card: true, sort: "id" }).map(
      (d) => d.frontmatter.id,
    ),
    ["alice-plum-ocean"],
  );
  assert.deepEqual(
    filterAndSortPieces(withCards, { peer_card: false, sort: "id" }).map(
      (d) => d.frontmatter.id,
    ),
    ["a", "b", "c", "d", "plain"],
  );
  assert.deepEqual(parseListPiecesQuery({ peer_card: "true" }), {
    peer_card: true,
  });
  assert.deepEqual(parseListPiecesQuery({ peer_card: "0" }), {
    peer_card: false,
  });
  assert.deepEqual(parseListPiecesQuery({ peer_card: "1" }), {
    peer_card: true,
  });
  assert.deepEqual(parseListPiecesQuery({ peer_card: "false" }), {
    peer_card: false,
  });
  assert.deepEqual(parseListPiecesQuery({ peer_card: true }), {
    peer_card: true,
  });
  // F11 (quilt-wired-stool): garbage values used to silently coerce to
  // `false` and flip the filter — now a strict 400 naming the remedy.
  assert.throws(
    () => parseListPiecesQuery({ peer_card: "zzz-nonexistent-token" }),
    (e: unknown) =>
      e instanceof GateError &&
      e.code === "invalid_field" &&
      /peer_card must be true\|false/.test(e.message) &&
      /peer_card=true&owner=/.test(e.message),
  );
  assert.throws(
    () => parseListPiecesQuery({ peer_card: "bdshbmlhsdbh" }),
    (e: unknown) => e instanceof GateError && e.code === "invalid_field",
  );
  assert.throws(
    () => parseListPiecesQuery({ peer_card: "" }),
    (e: unknown) => e instanceof GateError && e.code === "invalid_field",
  );
  // Documented composition: a specific actor's card.
  assert.deepEqual(
    filterAndSortPieces(withCards, {
      peer_card: true,
      owner: "alice",
      sort: "id",
    }).map((d) => d.frontmatter.id),
    ["alice-plum-ocean"],
  );
});

test("owner_set / due_date_set parse", () => {
  assert.deepEqual(parseListPiecesQuery({ owner_set: "true" }), {
    owner_set: true,
  });
  assert.deepEqual(parseListPiecesQuery({ due_date_set: "false" }), {
    due_date_set: false,
  });
});

test("time / time_before / time_after / time_set / sort time", () => {
  assert.deepEqual(
    filterAndSortPieces(sample, { time: "09:00", sort: "id" }).map(
      (d) => d.frontmatter.id,
    ),
    ["b", "d"],
  );
  assert.deepEqual(
    filterAndSortPieces(sample, {
      time_before: "09:00",
      sort: "id",
    }).map((d) => d.frontmatter.id),
    ["b", "d"],
  );
  assert.deepEqual(
    filterAndSortPieces(sample, {
      time_after: "10:00",
      sort: "id",
    }).map((d) => d.frontmatter.id),
    ["a"],
  );
  assert.deepEqual(
    filterAndSortPieces(sample, { time_set: true, sort: "id" }).map(
      (d) => d.frontmatter.id,
    ),
    ["a", "b", "d"],
  );
  assert.deepEqual(
    filterAndSortPieces(sample, { time_set: false, sort: "id" }).map(
      (d) => d.frontmatter.id,
    ),
    ["c"],
  );
  assert.deepEqual(
    filterAndSortPieces(sample, { sort: "time", order: "asc" }).map(
      (d) => d.frontmatter.id,
    ),
    ["b", "d", "a", "c"],
  );
  assert.deepEqual(parseListPiecesQuery({ time_set: "1", sort: "time" }), {
    time_set: true,
    sort: "time",
  });
});

test("parseListPiecesQuery limit/offset and listPiecesPage", () => {
  assert.deepEqual(parseListPiecesQuery({ limit: "2", offset: "1" }), {
    limit: 2,
    offset: 1,
  });
  assert.throws(
    () => parseListPiecesQuery({ limit: "0" }),
    (e: unknown) => e instanceof GateError && e.code === "invalid_field",
  );
  const page = listPiecesPage(sample, { sort: "id", limit: 2, offset: 1 });
  assert.equal(page.total, 4);
  assert.equal(page.truncated, true);
  assert.equal(page.next, 3);
  assert.deepEqual(
    page.pieces.map((d) => d.frontmatter.id),
    ["b", "c"],
  );
  const last = listPiecesPage(sample, { sort: "id", limit: 2, offset: 2 });
  assert.equal(last.truncated, false);
  assert.equal(last.next, undefined);
});

test("q filters Summary case-insensitively; include parses notes|events", () => {
  const withSummary = [
    doc({ id: "a", owner: "alice" }),
    {
      ...doc({ id: "hook", owner: "bob" }),
      body: {
        summary: "Ship send_webhook delivery",
        successCriteria: "done",
        notes: "secret notes",
        links: "",
      },
    },
  ];
  assert.deepEqual(
    filterAndSortPieces(withSummary, { q: "SEND_WEBHOOK", sort: "id" }).map(
      (d) => d.frontmatter.id,
    ),
    ["hook"],
  );
  assert.deepEqual(
    filterAndSortPieces(withSummary, { q: "missing", sort: "id" }).map(
      (d) => d.frontmatter.id,
    ),
    [],
  );
  assert.deepEqual(parseListPiecesQuery({ q: "  webhook  " }), {
    q: "  webhook  ",
  });
  assert.deepEqual(parseListPiecesQuery({ q: "" }), {});
  assert.throws(
    () => parseListPiecesQuery({ q: "x".repeat(201) }),
    (e: unknown) => e instanceof GateError && e.code === "invalid_field",
  );
  assert.deepEqual(parseListPiecesQuery({ include: "notes,events" }), {
    include: ["notes", "events"],
  });
  assert.deepEqual(parseListPiecesQuery({ include: ["events", "notes"] }), {
    include: ["events", "notes"],
  });
  assert.throws(
    () => parseListPiecesQuery({ include: "body" }),
    (e: unknown) => e instanceof GateError && e.code === "invalid_field",
  );
});
