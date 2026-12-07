import assert from "node:assert/strict";
import { test } from "node:test";
import {
  appendMember,
  appendReciprocalLink,
  extractInternalIds,
  hasLinkLine,
  hasMember,
  parseLinkLines,
  parseMembers,
  removeReciprocalLink,
} from "../src/docs/links.js";
import { parseDocument } from "../src/docs/parse.js";

const sample = `---
id: P1
kind: work
status: Open
close_reason: null
owner: ""
user: alice
team: t
due_date: null
inspired_by: null
duplicate_of: null
events: []
---
## Summary

s

## Success Criteria

sc

## Notes


## Links

- inspired: [C1](../work/C1.md)
`;

test("parse and idempotent append", () => {
  const doc = parseDocument("work/P1.md", sample);
  assert.equal(hasLinkLine(doc.body.links, "inspired", "C1"), true);
  const once = appendReciprocalLink(doc, "inspired", "C1");
  const again = appendReciprocalLink(
    parseDocument(doc.path, once),
    "inspired",
    "C1",
  );
  assert.equal(
    parseLinkLines(parseDocument(doc.path, once).body.links).filter(
      (l) => l.id === "C1",
    ).length,
    1,
  );
  assert.equal(
    parseLinkLines(parseDocument(doc.path, again).body.links).filter(
      (l) => l.id === "C1",
    ).length,
    1,
  );
});

test("remove reciprocal link", () => {
  const doc = parseDocument("work/P1.md", sample);
  const cleared = removeReciprocalLink(doc, "inspired", "C1");
  const parsed = parseDocument(doc.path, cleared);
  assert.equal(hasLinkLine(parsed.body.links, "inspired", "C1"), false);
});

test("extract internal ids", () => {
  const ids = extractInternalIds(
    "- inspired: [C1](../work/C1.md)\n- see [T](../teams/T.md)",
  );
  assert.ok(ids.includes("C1"));
  assert.ok(ids.includes("T"));
});

test("member lines parse and append idempotently", () => {
  const doc = parseDocument("work/P1.md", sample);
  assert.equal(hasMember(doc.body.links, "alice"), false);
  const once = appendMember(doc, "alice");
  const parsed = parseDocument(doc.path, once);
  assert.deepEqual(parseMembers(parsed.body.links), ["alice"]);
  const again = appendMember(parsed, "alice");
  assert.deepEqual(parseMembers(parseDocument(doc.path, again).body.links), [
    "alice",
  ]);
  const withBob = appendMember(parseDocument(doc.path, again), "bob");
  assert.deepEqual(parseMembers(parseDocument(doc.path, withBob).body.links), [
    "alice",
    "bob",
  ]);
});
