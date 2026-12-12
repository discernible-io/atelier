import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { storeLockPath, withStoreLock } from "../src/git/store-lock.js";
import { GateError } from "../src/types.js";

test("storeLockPath sits beside bareDir", () => {
  assert.equal(
    storeLockPath("/data/canonical.git"),
    path.join("/data", ".atelier-store.lock"),
  );
});

test("withStoreLock runs critical section and releases", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "atelier-lock-"));
  const lockPath = path.join(dir, ".atelier-store.lock");
  const out = withStoreLock(lockPath, () => {
    assert.ok(fs.existsSync(lockPath));
    return 42;
  });
  assert.equal(out, 42);
  assert.equal(fs.existsSync(lockPath), false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("withStoreLock breaks stale lock (dead pid)", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "atelier-lock-"));
  const lockPath = path.join(dir, ".atelier-store.lock");
  // PID 2^22+ is almost never alive on Linux; kill(pid,0) fails.
  fs.writeFileSync(lockPath, "999999999\n0\n", "utf8");
  const got = withStoreLock(lockPath, () => "ok", { waitMs: 2000 });
  assert.equal(got, "ok");
  assert.equal(fs.existsSync(lockPath), false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("concurrent store locks serialize appends without torn writes", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "atelier-lock-"));
  const lockPath = path.join(dir, ".atelier-store.lock");
  const outFile = path.join(dir, "out.txt");
  const worker = fileURLToPath(
    new URL("./fixtures/store-lock-worker.mjs", import.meta.url),
  );
  // Parallel contend via bash (spawnSync alone would be sequential).
  const script = [0, 1, 2, 3]
    .map(
      (i) =>
        `${JSON.stringify(process.execPath)} ${JSON.stringify(worker)} ${JSON.stringify(lockPath)} ${JSON.stringify(outFile)} ${i}`,
    )
    .join(" & ");
  const parallel = spawnSync("bash", ["-c", `${script}; wait`], {
    encoding: "utf8",
    timeout: 20_000,
  });
  assert.equal(parallel.status, 0, parallel.stderr || parallel.stdout);
  const lines = fs.readFileSync(outFile, "utf8").trim().split("\n");
  assert.equal(lines.length, 4);
  assert.deepEqual([...lines].sort(), ["0", "1", "2", "3"]);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("withStoreLock times out when held", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "atelier-lock-"));
  const lockPath = path.join(dir, ".atelier-store.lock");
  fs.writeFileSync(lockPath, `${process.pid}\n${Date.now()}\n`, "utf8");
  assert.throws(
    () =>
      withStoreLock(lockPath, () => "nope", { waitMs: 80, staleMs: 60_000 }),
    (e: unknown) =>
      e instanceof GateError &&
      e.code === "cas_conflict" &&
      /store lock busy/.test(e.message),
  );
  fs.unlinkSync(lockPath);
  fs.rmSync(dir, { recursive: true, force: true });
});
