import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { WatchStore, emptyWatches } from "../src/store/watches.js";

function newStore(): { store: WatchStore; dir: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "watches-test-"));
  return { store: new WatchStore(dir), dir };
}

test("concurrent first-time PUTs do not clobber each other (the deploy-day wipe)", async () => {
  const { store } = newStore();
  // Simulates the post-deploy re-PUT burst: several actors setting watches
  // for the first time, concurrently.
  const actors = ["a", "b", "c", "d", "e"];
  await Promise.all(
    actors.map((a) =>
      store.set(a, {
        ...emptyWatches(),
        prefixes: [`[${a.toUpperCase()}]`],
        teams: [`team-${a}`],
      }),
    ),
  );
  for (const a of actors) {
    const w = store.get(a);
    assert.deepEqual(w.prefixes, [`[${a.toUpperCase()}]`], `actor ${a} kept`);
    assert.deepEqual(w.teams, [`team-${a}`]);
  }
});

test("rotateSecret survives a concurrent set (secret no longer vanishes)", async () => {
  const { store } = newStore();
  await store.set("alice", { ...emptyWatches(), pieces: ["x"] });
  const [secret] = await Promise.all([
    store.rotateSecret("alice"),
    store.set("bob", { ...emptyWatches(), pieces: ["y"] }),
  ]);
  assert.ok(store.hasSecret("alice"), "alice secret survived bob's set");
  assert.equal(store.getSecret("alice"), secret);
  assert.deepEqual(store.get("bob").pieces, ["y"]);
  assert.deepEqual(store.get("alice").pieces, ["x"]);
});

test("corrupt main file falls back to .bak instead of masquerading as empty", async () => {
  const { store, dir } = newStore();
  await store.set("alice", { ...emptyWatches(), pieces: ["keep-me"] });

  // Simulate a torn write / corruption of the main file.
  fs.writeFileSync(path.join(dir, "watches.json"), '{"actors":{ "ali', "utf8");

  const w = store.get("alice");
  assert.deepEqual(w.pieces, ["keep-me"], "backup served on corrupt main");

  // A subsequent set heals the main file (no empty view persisted).
  await store.set("bob", { ...emptyWatches(), pieces: ["b"] });
  const onDisk = JSON.parse(
    fs.readFileSync(path.join(dir, "watches.json"), "utf8"),
  );
  assert.ok(onDisk.actors.alice, "alice record healed back to disk");
  assert.ok(onDisk.actors.bob);
  assert.deepEqual(
    JSON.parse(fs.readFileSync(path.join(dir, "watches.json"), "utf8")).actors
      .alice.watches.pieces,
    ["keep-me"],
  );
});

test("missing store is empty but never blocks a first write", () => {
  const { store } = newStore();
  assert.deepEqual(store.get("nobody"), emptyWatches());
});
