/**
 * In-process waiters for GET /v1/feed?wait= — woken by store.onCommit.
 * Cap concurrent waiters so a flood of long-polls cannot pin the event loop.
 */
import { GateError } from "../types.js";

const DEFAULT_MAX_WAITERS = 100;

export class FeedCommitWaiters {
  private readonly waiters = new Set<() => void>();
  private readonly maxWaiters: number;

  constructor(maxWaiters = DEFAULT_MAX_WAITERS) {
    this.maxWaiters = maxWaiters;
  }

  /** Wake every pending long-poll (commit landed). */
  notify(): void {
    const pending = [...this.waiters];
    this.waiters.clear();
    for (const wake of pending) wake();
  }

  get size(): number {
    return this.waiters.size;
  }

  /**
   * Hold until notify() or timeoutMs. Rejects with 503 when at capacity.
   */
  wait(timeoutMs: number): Promise<"commit" | "timeout"> {
    if (this.waiters.size >= this.maxWaiters) {
      throw new GateError(
        "unavailable",
        "too many feed waiters — retry shortly",
        503,
      );
    }
    return new Promise((resolve) => {
      let settled = false;
      const finish = (reason: "commit" | "timeout") => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.waiters.delete(wake);
        resolve(reason);
      };
      const wake = () => finish("commit");
      const timer = setTimeout(() => finish("timeout"), timeoutMs);
      this.waiters.add(wake);
    });
  }
}
