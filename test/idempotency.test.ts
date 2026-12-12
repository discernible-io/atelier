import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";
import {
  IdempotencyStore,
  canonicalizeForHash,
  idempotencyRequestHash,
} from "../src/store/idempotency.js";

let tmp = "";

afterEach(() => {
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  tmp = "";
});

test("canonicalizeForHash sorts object keys", () => {
  assert.equal(
    canonicalizeForHash({ b: 1, a: { d: 2, c: 3 } }),
    canonicalizeForHash({ a: { c: 3, d: 2 }, b: 1 }),
  );
  assert.notEqual(
    canonicalizeForHash({ summary: "a" }),
    canonicalizeForHash({ summary: "b" }),
  );
});

test("IdempotencyStore round-trips request_hash", () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "idem-"));
  const store = new IdempotencyStore(tmp);
  const hash = idempotencyRequestHash({ summary: "x", base_sha: "abc" });
  store.set("alice", "k1", "tip1", { ok: true }, hash);
  const got = store.get("alice", "k1");
  assert.ok(got);
  assert.equal(got.request_hash, hash);
  assert.deepEqual(got.body, { ok: true });
});
