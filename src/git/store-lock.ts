/**
 * Cross-process exclusive lock for GitStore mutations (CC-0008).
 * Serializes sync/check/commit across API processes that share a bare SoT
 * (distinct worktrees still need this so tip CAS cannot interleave mid-write).
 */
import fs from "node:fs";
import path from "node:path";
import { GateError } from "../types.js";

const DEFAULT_STALE_MS = 120_000;
const DEFAULT_WAIT_MS = 30_000;
const SPIN_MS = 25;

function sleepSync(ms: number): void {
  const buf = new SharedArrayBuffer(4);
  const view = new Int32Array(buf);
  Atomics.wait(view, 0, 0, ms);
}

function isPidAlive(pid: number): boolean {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function readLockMeta(lockPath: string): { pid: number; at: number } | null {
  try {
    const raw = fs.readFileSync(lockPath, "utf8");
    const [pidLine, atLine] = raw.split("\n");
    const pid = Number(pidLine);
    const at = Number(atLine);
    if (!Number.isFinite(pid) || !Number.isFinite(at)) return null;
    return { pid, at };
  } catch {
    return null;
  }
}

/** Resolve lock path beside the shared bare repo (data mount). */
export function storeLockPath(bareDir: string): string {
  return path.join(path.dirname(path.resolve(bareDir)), ".atelier-store.lock");
}

/**
 * Run `fn` while holding an exclusive lock file (O_EXCL). Stale locks
 * (dead pid or age > staleMs) are broken. Throws GATE busy on wait timeout.
 */
export function withStoreLock<T>(
  lockPath: string,
  fn: () => T,
  opts?: { staleMs?: number; waitMs?: number },
): T {
  const staleMs = opts?.staleMs ?? DEFAULT_STALE_MS;
  const waitMs = opts?.waitMs ?? DEFAULT_WAIT_MS;
  const deadline = Date.now() + waitMs;
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });

  while (true) {
    try {
      const fd = fs.openSync(lockPath, "wx");
      try {
        fs.writeFileSync(fd, `${process.pid}\n${Date.now()}\n`, "utf8");
        return fn();
      } finally {
        try {
          fs.closeSync(fd);
        } catch {
          /* already closed */
        }
        try {
          fs.unlinkSync(lockPath);
        } catch {
          /* raced */
        }
      }
    } catch (e) {
      const err = e as NodeJS.ErrnoException;
      if (err.code !== "EEXIST") throw e;

      const meta = readLockMeta(lockPath);
      const stale =
        !meta || !isPidAlive(meta.pid) || Date.now() - meta.at > staleMs;
      if (stale) {
        try {
          fs.unlinkSync(lockPath);
          continue;
        } catch {
          /* another process won the race */
        }
      }

      if (Date.now() >= deadline) {
        throw new GateError(
          "cas_conflict",
          `store lock busy (${lockPath}) — another gate process is committing; retry`,
          409,
        );
      }
      sleepSync(SPIN_MS);
    }
  }
}
