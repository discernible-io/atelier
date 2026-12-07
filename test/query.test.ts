import assert from "node:assert/strict";
import { test } from "node:test";
import { filterAndSortDocs, parseListDocsQuery } from "../src/docs/query.js";
import type { AtelierDocument, Frontmatter } from "../src/types.js";
import { GateError } from "../src/types.js";

function fm(partial: Partial<Frontmatter>): Frontmatter {
  return {
    id: "1",
    kind: "work",
    status: "Open",
    close_reason: null,
    rodit_id: partial.rodit_id ?? partial.owner ?? "alice",
    owner: "",
    user: "alice",
    team: "t",
    due_date: null,
    approved_by: null,
    inspired_by: null,
    duplicate_of: null,
    events: [{ at: "2026-01-01T00:00:00.000Z", by: "alice", type: "create" }],
    ...partial,
  };
}

function doc(partial: Partial<Frontmatter>): AtelierDocument {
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
    status: "Open",
  }),
  doc({
    id: "b",
    owner: "bob",
    team: "platform",
    due_date: "2026-01-01",
    status: "Closed",
    close_reason: "Completed",
    events: [
      { at: "2026-01-01T00:00:00.000Z", by: "bob", type: "create" },
      { at: "2026-02-01T00:00:00.000Z", by: "bob", type: "complete" },
    ],
  }),
  doc({
    id: "c",
    owner: "",
    team: "ops",
    due_date: null,
    status: "Open",
  }),
  doc({
    id: "d",
    owner: "alice",
    team: "ops",
    due_date: "2026-02-01",
    status: "Open",
  }),
];

test("parseListDocsQuery accepts filters and rejects bad enums", () => {
  assert.deepEqual(
    parseListDocsQuery({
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
      event: "complete",
    },
  );
  assert.throws(
    () => parseListDocsQuery({ sort: "priority" }),
    (e: unknown) => e instanceof GateError && e.code === "invalid_document",
  );
  assert.throws(
    () => parseListDocsQuery({ status: "Done" }),
    (e: unknown) => e instanceof GateError && e.code === "invalid_document",
  );
});

test("filter by owner / status / team / event", () => {
  assert.deepEqual(
    filterAndSortDocs(sample, { owner: "alice", sort: "id" }).map(
      (d) => d.frontmatter.id,
    ),
    ["a", "d"],
  );
  assert.deepEqual(
    filterAndSortDocs(sample, { owner: "", sort: "id" }).map(
      (d) => d.frontmatter.id,
    ),
    ["c"],
  );
  assert.deepEqual(
    filterAndSortDocs(sample, { status: "Closed", sort: "id" }).map(
      (d) => d.frontmatter.id,
    ),
    ["b"],
  );
  assert.deepEqual(
    filterAndSortDocs(sample, { team: "ops", sort: "id" }).map(
      (d) => d.frontmatter.id,
    ),
    ["c", "d"],
  );
  assert.deepEqual(
    filterAndSortDocs(sample, { event: "complete", sort: "id" }).map(
      (d) => d.frontmatter.id,
    ),
    ["b"],
  );
});

test("default sort is due_date asc with nulls last", () => {
  assert.deepEqual(
    filterAndSortDocs(sample).map((d) => d.frontmatter.id),
    ["b", "d", "a", "c"],
  );
});

test("sort by owner / status / event desc", () => {
  // empty owner sorts last in asc (same rule as null due_date)
  assert.deepEqual(
    filterAndSortDocs(sample, { sort: "owner", order: "asc" }).map(
      (d) => d.frontmatter.id,
    ),
    ["a", "d", "b", "c"],
  );
  // status desc: Open > Closed lexicographically → Open first
  assert.deepEqual(
    filterAndSortDocs(sample, {
      kind: "work",
      sort: "status",
      order: "desc",
    }).map((d) => d.frontmatter.id),
    ["a", "c", "d", "b"],
  );
  assert.deepEqual(
    filterAndSortDocs(sample, { sort: "event", order: "desc" }).map(
      (d) => d.frontmatter.id,
    ),
    ["b", "a", "c", "d"],
  );
});

test("due_before / due_after", () => {
  assert.deepEqual(
    filterAndSortDocs(sample, {
      due_before: "2026-02-01",
      sort: "due_date",
    }).map((d) => d.frontmatter.id),
    ["b", "d"],
  );
  assert.deepEqual(
    filterAndSortDocs(sample, {
      due_after: "2026-02-01",
      sort: "due_date",
    }).map((d) => d.frontmatter.id),
    ["d", "a"],
  );
});
