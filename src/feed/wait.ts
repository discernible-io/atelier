/**
 * THE feed projection + long-poll path — one implementation for every
 * caller. The HTTP route and the MCP feed tool had grown two copies of the
 * wait loop and they drifted (route: wake-driven via FeedCommitWaiters with
 * abort-awareness; MCP: fixed 400ms polling without a wake bridge). This
 * helper is the single behavior (stud-ice-cinch); callers pass their
 * context, the loop lives here.
 *
 * Contract: project once; when waitSec is set and the projection holds no
 * non-derived event (due_passed alone must not skip the wait) and no rewind,
 * hold until a commit wakes the bridge, the tip moves (a single probe on the
 * first slice catches a commit that landed between projecting and waiting —
 * the old loop burned one rev-parse per 400ms slice, ~75 per wait=30), the
 * deadline passes, or the caller aborts; then project again. The wake
 * bridge's GateError 503 (overload) propagates verbatim — HTTP sets
 * Retry-After, MCP surfaces the tool error.
 */
import type { RepoStore } from "../git/types.js";
import { logger } from "../logging/logger.js";
import type { FeedWatches } from "../store/watches.js";
import type { AtelierPiece } from "../types.js";
import { projectFeed, type FeedProjection, type FeedQuery } from "./project.js";

/** Wake bridge contract (satisfied by FeedCommitWaiters). */
export type FeedWakeBridge = {
  wait: (sliceMs: number) => Promise<"commit" | "timeout">;
};

export type FeedWaitOptions = {
  store: RepoStore;
  /** Fresh docs per projection (the inventory can re-walk after a sync). */
  docs: () => AtelierPiece[];
  actor: string;
  watches: FeedWatches;
  query: FeedQuery;
  waitSec?: number;
  /** Wake bridge when the host process has one. Without it the helper
   * falls back to bounded tip-probe slices (same as the pre-2.8.1 MCP
   * loop). A process that mutates through the same store should wire one:
   * store.onCommit = () => feedWaiters.notify(). */
  wake?: FeedWakeBridge;
  /** Heal-before-announce: reconcile out-of-band drift so the feed carries
   * tombstones at teardown time, not whenever someone next runs sanity. */
  reconcile?: () => void;
  /** Request-abort check (HTTP passes res.writableEnded || req.aborted). */
  shouldAbort?: () => boolean;
};

const hasRealEvents = (events: { derived?: boolean }[]) =>
  events.some((e) => !e.derived);

export async function feedProjectionWithWait(
  opts: FeedWaitOptions,
): Promise<FeedProjection> {
  const projectOnce = () => {
    if (opts.reconcile) {
      try {
        opts.reconcile();
      } catch (e) {
        logger.warn("feed reconcile failed", {
          component: "feed",
          operation: "feed.reconcile",
          sourceId: "feed/wait",
          result: "failure",
          resultText: e instanceof Error ? e.message : String(e),
        });
      }
    }
    return projectFeed(
      opts.store,
      opts.docs(),
      opts.actor,
      opts.watches,
      opts.query,
    );
  };

  const out = projectOnce();
  if (opts.waitSec === undefined || hasRealEvents(out.events) || out.rewind) {
    return out;
  }

  const tip0 = opts.store.tipSha();
  const deadline = Date.now() + opts.waitSec * 1000;
  let firstSlice = true;
  while (Date.now() < deadline) {
    if (opts.shouldAbort?.()) break;
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    const slice = Math.min(400, remaining);
    if (opts.wake) {
      const woken = await opts.wake.wait(slice);
      // Wake path: a commit landed — re-project directly, no tip probe.
      // Timeout slices do NOT probe the tip either; the single first-slice
      // probe covers the between-projecting-and-waiting window.
      if (woken === "commit") break;
      if (firstSlice && opts.store.tipSha() !== tip0) break;
    } else {
      await new Promise((r) => setTimeout(r, slice));
      if (opts.store.tipSha() !== tip0) break;
    }
    firstSlice = false;
  }
  return projectOnce();
}
