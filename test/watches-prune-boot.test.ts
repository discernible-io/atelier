import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { WatchStore } from "../src/store/watches.js";

let tmp: string;
let watches: WatchStore;

before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "atelier-prune-boot-"));
  watches = new WatchStore(tmp);
});

after(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

test("pruneClosedPiecesSync drops Closed and missing ids across actors", async () => {
  await watches.set("alice", {
    pieces: ["open-a", "closed-b", "ghost-c"],
    teams: [],
    prefixes: [],
    actors: [],
    mutes: [],
    push: {},
  });
  await watches.set("bob", {
    pieces: ["closed-b", "open-d"],
    teams: [],
    prefixes: [],
    actors: [],
    mutes: [],
    push: {},
  });

  const closed = new Set(["closed-b"]);
  const known = new Set(["open-a", "closed-b", "open-d"]);
  const out = watches.pruneClosedPiecesSync(
    (id) => closed.has(id) || !known.has(id),
  );
  assert.equal(out.actorsTouched, 2);
  assert.equal(out.idsRemoved, 3); // closed-b x2 + ghost-c

  assert.deepEqual(watches.get("alice").pieces, ["open-a"]);
  assert.deepEqual(watches.get("bob").pieces, ["open-d"]);
});

test("pruneClosedPiecesSync is a no-op when nothing Closed", () => {
  const out = watches.pruneClosedPiecesSync(() => false);
  assert.equal(out.actorsTouched, 0);
  assert.equal(out.idsRemoved, 0);
  assert.deepEqual(watches.get("alice").pieces, ["open-a"]);
});
