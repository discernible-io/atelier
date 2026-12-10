import assert from "node:assert/strict";
import { test } from "node:test";
import { WORDS, WORD_ID_RE, isUlid, newDocId } from "../src/ids/words.js";

test("word ids match the scheme and use dictionary words", () => {
  const id = newDocId();
  assert.match(id, WORD_ID_RE);
  for (const w of id.split("-")) {
    assert.ok(WORDS.includes(w), `word ${w} not in dictionary`);
  }
});

test("word ids are unique across generations", () => {
  const taken = new Set<string>();
  for (let i = 0; i < 1000; i++) {
    const id = newDocId(taken);
    assert.ok(!taken.has(id));
    taken.add(id);
  }
});

test("legacy ULIDs are detected but never generated", () => {
  assert.ok(isUlid("01M9BDKWG158K4SEPPBYZHW73B"));
  assert.ok(!isUlid(newDocId()));
});

test("word id space exceeds hundreds of millions", () => {
  assert.ok(WORDS.length ** 3 > 500_000_000);
});
