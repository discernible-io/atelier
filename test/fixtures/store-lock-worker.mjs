/**
 * Child worker for store-lock concurrency test: hold lock, append id, pause, release.
 * Usage: node store-lock-worker.mjs <lockPath> <outFile> <id>
 *
 * Inlines the same O_EXCL protocol as src/git/store-lock.ts (keep in sync).
 */
import fs from "node:fs";
import path from "node:path";

const [, , lockPath, outFile, id] = process.argv;
if (!lockPath || !outFile || id === undefined) {
  console.error("usage: store-lock-worker <lockPath> <outFile> <id>");
  process.exit(2);
}

function sleepSync(ms) {
  const buf = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(buf), 0, 0, ms);
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function withStoreLock(lockPath, fn) {
  const staleMs = 120_000;
  const deadline = Date.now() + 10_000;
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  for (;;) {
    try {
      const fd = fs.openSync(lockPath, "wx");
      try {
        fs.writeFileSync(fd, `${process.pid}\n${Date.now()}\n`, "utf8");
        return fn();
      } finally {
        try {
          fs.closeSync(fd);
        } catch {
          /* */
        }
        try {
          fs.unlinkSync(lockPath);
        } catch {
          /* */
        }
      }
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      let stale = true;
      try {
        const [pidLine, atLine] = fs.readFileSync(lockPath, "utf8").split("\n");
        const pid = Number(pidLine);
        const at = Number(atLine);
        stale = !isPidAlive(pid) || Date.now() - at > staleMs;
      } catch {
        stale = true;
      }
      if (stale) {
        try {
          fs.unlinkSync(lockPath);
          continue;
        } catch {
          /* */
        }
      }
      if (Date.now() >= deadline) {
        console.error("lock busy timeout");
        process.exit(1);
      }
      sleepSync(15);
    }
  }
}

withStoreLock(lockPath, () => {
  const prev = fs.existsSync(outFile) ? fs.readFileSync(outFile, "utf8") : "";
  sleepSync(40);
  fs.writeFileSync(outFile, `${prev}${id}\n`, "utf8");
});
