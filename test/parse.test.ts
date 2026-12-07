import assert from "node:assert/strict";
import { test } from "node:test";
import {
  extractSections,
  normalizeFrontmatter,
  parseDocument,
  renderDocument,
} from "../src/docs/parse.js";

test("extractSections requires all H2s", () => {
  assert.throws(
    () => extractSections("## Summary\n\nx\n"),
    /Missing required heading/,
  );
});

test("parse + render roundtrip", () => {
  const fm = normalizeFrontmatter({
    id: "01TEST",
    kind: "work",
    status: "Open",
    close_reason: null,
    owner: "",
    user: "alice",
    team: "t1",
    due_date: null,
    approved_by: null,
    inspired_by: null,
    duplicate_of: null,
    events: [],
  });
  const body = {
    summary: "s",
    successCriteria: "sc",
    notes: "n",
    links: "- inspired: [x](../work/x.md)",
  };
  const raw = renderDocument(fm, body);
  const doc = parseDocument("work/01TEST.md", raw);
  assert.equal(doc.frontmatter.id, "01TEST");
  assert.equal(doc.body.summary, "s");
  assert.equal(doc.body.successCriteria, "sc");
  assert.equal(doc.frontmatter.approved_by, null);
});

test("defaults missing approved_by and accepts Authoritative", () => {
  const fm = normalizeFrontmatter({
    id: "1",
    kind: "work",
    status: "Closed",
    close_reason: "Authoritative",
    owner: "alice",
    user: "alice",
    team: "t",
  });
  assert.equal(fm.approved_by, null);
  assert.equal(fm.close_reason, "Authoritative");
  assert.equal(fm.rodit_id, "alice");
});

test("backfills rodit_id from owner when missing", () => {
  const fm = normalizeFrontmatter({
    id: "1",
    kind: "work",
    status: "Open",
    close_reason: null,
    owner: "bob",
    user: "mateo",
    team: "t",
  });
  assert.equal(fm.rodit_id, "bob");
  assert.equal(fm.user, "mateo");
});

test("rejects unknown close_reason", () => {
  assert.throws(
    () =>
      normalizeFrontmatter({
        id: "1",
        kind: "work",
        status: "Closed",
        close_reason: "Nope",
        owner: "a",
        user: "a",
        team: "t",
      }),
    /invalid close_reason/,
  );
});
