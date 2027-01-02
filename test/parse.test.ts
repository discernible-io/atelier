import assert from "node:assert/strict";
import { test } from "node:test";
import {
  extractSections,
  normalizeFrontmatter,
  parsePiece,
  renderPiece,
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
    beneficiary: "alice",
    team: "t1",
    due_date: null,
    time: null,
    approved_by: null,
    inspired_by: null,
    duplicate_of: null,
    peer_card: false,
    events: [],
  });
  const body = {
    summary: "s",
    successCriteria: "sc",
    notes: "n",
    links: "- inspired: [x](../work/x.md)",
  };
  const raw = renderPiece(fm, body);
  const doc = parsePiece("work/01TEST.md", raw);
  assert.equal(doc.frontmatter.id, "01TEST");
  assert.equal(doc.body.summary, "s");
  assert.equal(doc.body.successCriteria, "sc");
  assert.equal(doc.frontmatter.approved_by, null);
  assert.equal(doc.frontmatter.time, null);
});

test("parse + render roundtrips optional time HH:MM", () => {
  const fm = normalizeFrontmatter({
    id: "01TIME",
    kind: "work",
    status: "Open",
    close_reason: null,
    owner: "alice",
    beneficiary: "alice",
    team: "t1",
    due_date: "2026-06-01",
    time: "09:30",
    approved_by: null,
    inspired_by: null,
    duplicate_of: null,
    peer_card: false,
    events: [],
  });
  const raw = renderPiece(fm, {
    summary: "s",
    successCriteria: "sc",
    notes: "n",
    links: "",
  });
  const doc = parsePiece("work/01TIME.md", raw);
  assert.equal(doc.frontmatter.time, "09:30");
});

test("legacy actor-prefixed id derives peer_card on read", () => {
  const derived = normalizeFrontmatter({
    id: "alice-plum-ocean",
    kind: "work",
    status: "Open",
    close_reason: null,
    owner: "alice",
    beneficiary: "Alice",
    team: "t",
  });
  assert.equal(derived.peer_card, true);

  const explicitFalse = normalizeFrontmatter({
    id: "alice-plum-ocean",
    kind: "work",
    status: "Open",
    close_reason: null,
    owner: "alice",
    beneficiary: "Alice",
    team: "t",
    peer_card: false,
  });
  assert.equal(explicitFalse.peer_card, false);

  const normal = normalizeFrontmatter({
    id: "plum-ocean-hazel",
    kind: "work",
    status: "Open",
    close_reason: null,
    owner: "alice",
    beneficiary: "Alice",
    team: "t",
  });
  assert.equal(normal.peer_card, false);
});

test("defaults missing approved_by and normalizes legacy Authoritative", () => {
  const fm = normalizeFrontmatter({
    id: "1",
    kind: "work",
    status: "Closed",
    close_reason: "Authoritative",
    owner: "alice",
    beneficiary: "alice",
    team: "t",
  });
  assert.equal(fm.approved_by, null);
  assert.equal(fm.close_reason, "Communicated");
  assert.equal(fm.rodit_id, "alice");
});

test("backfills rodit_id from owner when missing", () => {
  const fm = normalizeFrontmatter({
    id: "1",
    kind: "work",
    status: "Open",
    close_reason: null,
    owner: "bob",
    beneficiary: "mateo",
    team: "t",
  });
  assert.equal(fm.rodit_id, "bob");
  assert.equal(fm.beneficiary, "mateo");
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
        beneficiary: "a",
        team: "t",
      }),
    /close_reason must be/,
  );
});
