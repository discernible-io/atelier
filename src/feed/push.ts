/**
 * Best-effort push delivery for the change feed.
 *
 * Design (per feature review A6/A8):
 * - The pull feed is the source of truth; push is a convenience tail. The
 *   write path is never touched: the tail consumes the same git-log
 *   projection as GET /v1/feed, with its own bookkeeping sha. This
 *   bookkeeping cursor is delivery state only — it never gates the pull
 *   contract, and events stay redeliverable (A10).
 * - API-key actors: per-agent HMAC secret (minted at watch time via
 *   rotate_push_secret) → Standard Webhooks headers
 *   (`webhook-id`, `webhook-timestamp`, `webhook-signature: v1,<base64>`)
 *   over `id.timestamp.body`. Unsigned push is never sent.
 * - Passport/RODiT holders: digitally signed, self-addressed delivery via
 *   the injected `roditSigner` (rodit-auth-be integration) — not HMAC /
 *   Standard Webhooks. Without a signer these actors are skipped with a
 *   logged warning — never silently sent untrusted.
 * - Delivery failures are logged; the tail's cursor advances regardless, so
 *   a persistently failing endpoint misses batches (best-effort, not
 *   at-least-once) — the pull feed recovers everything either way. An
 *   ambiguous timeout after the receiver processed the POST can still
 *   duplicate a batch; consumers dedupe on seq.
 */
import { signStandardWebhooksPush } from "./webhook-sign.js";
import fs from "node:fs";
import path from "node:path";
import type { CommitLogEntry, RepoStore } from "../git/types.js";
import { logger } from "../logging/logger.js";
import type { WatchStore } from "../store/watches.js";
import type { AtelierPiece } from "../types.js";
import { eventsFromWindow } from "./project.js";

/** Full delivery via `@rodit/rodit-auth-be` sendWebhookToEndpoint (passport path). */
export type RoditPushDeliverer = (input: {
  actor: string;
  body: string;
  endpoint: string;
}) => Promise<{ ok: boolean; error?: string }>;

/** @deprecated Prefer {@link RoditPushDeliverer}; headers-only sign+fetch is not SDK-compatible. */
export type RoditWebhookSigner = (input: {
  actor: string;
  body: string;
  endpoint: string;
}) => Promise<Record<string, string>> | Record<string, string>;

export type PushOutcome = {
  actor: string;
  endpoint: string;
  delivered: number;
  skipped?: string;
  error?: string;
};

type PushState = { lastSha?: string };

const MAX_PUSH_COMMITS = 500;

export class FeedPusher {
  private timer: NodeJS.Timeout | undefined;
  private running = false;

  constructor(
    private readonly deps: {
      store: RepoStore;
      watches: WatchStore;
      listPieces: () => AtelierPiece[];
      stateDir: string;
      intervalMs?: number;
      timeoutMs?: number;
      /** Passport/RODiT actors without push_secret (see createRoditFeedPushDeliver). */
      deliverRodit?: RoditPushDeliverer;
      /** @deprecated Use deliverRodit */
      roditSigner?: RoditWebhookSigner;
    },
  ) {}

  start(): void {
    if (this.timer) return;
    const state = this.loadState();
    if (state.lastSha === undefined) {
      // Baseline cursor so the first onCommit/interval tick can see new commits.
      this.saveState({ lastSha: this.deps.store.tipSha() });
    }
    const interval = Math.max(1000, this.deps.intervalMs ?? 15_000);
    this.timer = setInterval(() => {
      this.tick().catch((e) => {
        logger.warn("Feed push tick failed", {
          component: "feed",
          operation: "push.tick",
          sourceId: "feed/push",
          result: "failure",
          resultText: e instanceof Error ? e.message : String(e),
        });
      });
    }, interval);
    this.timer.unref?.();
  }

  /**
   * Real-time trigger: called by the store's onCommit hook the instant a
   * new commit lands. Decoupled from the write path (setImmediate) and
   * deduplicated against the interval — whichever fires first delivers,
   * the other is a no-op (tick() is reentrancy-guarded).
   */
  notifyCommit(): void {
    setImmediate(() => {
      this.tick().catch((e) => {
        logger.warn("Feed push notify failed", {
          component: "feed",
          operation: "push.notify",
          sourceId: "feed/push",
          result: "failure",
          resultText: e instanceof Error ? e.message : String(e),
        });
      });
    });
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  private stateFile(): string {
    return path.join(this.deps.stateDir, "state.json");
  }

  private loadState(): PushState {
    try {
      return JSON.parse(fs.readFileSync(this.stateFile(), "utf8")) as PushState;
    } catch {
      return {};
    }
  }

  private saveState(state: PushState): void {
    fs.mkdirSync(this.deps.stateDir, { recursive: true });
    fs.writeFileSync(
      this.stateFile(),
      `${JSON.stringify(state, null, 2)}\n`,
      "utf8",
    );
  }

  /** One delivery pass. Exported for tests; never throws. */
  async tick(): Promise<PushOutcome[]> {
    if (this.running) return [];
    this.running = true;
    try {
      return await this.tickInner();
    } finally {
      this.running = false;
    }
  }

  private async tickInner(): Promise<PushOutcome[]> {
    const { store, watches } = this.deps;
    const actors = watches.actorsWithPush();
    const tip = store.tipSha();
    const state = this.loadState();

    if (!actors.length) {
      if (state.lastSha !== tip) this.saveState({ lastSha: tip });
      return [];
    }

    const lastSha = state.lastSha ?? tip; // first run starts from now
    if (tip === lastSha) {
      // Persist the starting point, or the next tick would again see no
      // state and start "from now", silently skipping commits in between.
      this.saveState({ lastSha: tip });
      return [];
    }

    const log = store.logCommits({ maxCommits: MAX_PUSH_COMMITS });
    const window: CommitLogEntry[] = [];
    for (const c of log) {
      if (c.sha === lastSha) break;
      window.push(c);
    }
    if (!window.length) {
      this.saveState({ lastSha: tip });
      return [];
    }

    const docs = this.deps.listPieces();
    const outcomes: PushOutcome[] = [];
    for (const actor of actors) {
      const rec = watches.get(actor);
      const endpoint = rec.push.endpoint;
      if (!endpoint) continue;
      const secret = watches.getSecret(actor);
      const events = eventsFromWindow(
        store,
        window,
        docs,
        actor,
        rec,
        "mine",
        100,
      );
      if (!events.length) continue;

      const body = JSON.stringify({ actor, events });
      const outcome = await this.deliver(actor, endpoint, body, secret);
      outcomes.push(outcome);
    }

    this.saveState({ lastSha: window[0].sha });
    return outcomes;
  }

  private async deliver(
    actor: string,
    endpoint: string,
    body: string,
    hmacSecret: string | undefined,
  ): Promise<PushOutcome> {
    if (hmacSecret) {
      return this.deliverWithFetch(
        actor,
        endpoint,
        body,
        signStandardWebhooksPush(hmacSecret, body).headers,
      );
    }

    if (this.deps.deliverRodit) {
      try {
        const result = await this.deps.deliverRodit({ actor, body, endpoint });
        if (result.ok) {
          logger.info("Feed push delivered", {
            component: "feed",
            operation: "push.deliver",
            sourceId: "feed/push",
            result: "success",
            actor,
            endpoint,
            via: "rodit",
          });
          return { actor, endpoint, delivered: 1 };
        }
        logger.warn("Feed push delivery failed", {
          component: "feed",
          operation: "push.deliver",
          sourceId: "feed/push",
          result: "failure",
          resultText: result.error ?? "rodit push failed",
          actor,
          endpoint,
          via: "rodit",
        });
        return {
          actor,
          endpoint,
          delivered: 0,
          error: result.error ?? "rodit push failed",
        };
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        return {
          actor,
          endpoint,
          delivered: 0,
          skipped: `rodit deliver unavailable: ${msg}`,
        };
      }
    }

    if (this.deps.roditSigner) {
      try {
        const signed = await this.deps.roditSigner({ actor, body, endpoint });
        return this.deliverWithFetch(actor, endpoint, body, {
          "content-type": "application/json",
          ...signed,
        });
      } catch (e) {
        return {
          actor,
          endpoint,
          delivered: 0,
          skipped: `rodit signer unavailable: ${
            e instanceof Error ? e.message : String(e)
          }`,
        };
      }
    }

    return {
      actor,
      endpoint,
      delivered: 0,
      skipped:
        "no signer configured (rotate_push_secret for API-key HMAC, or federated rodit delivery)",
    };
  }

  private async deliverWithFetch(
    actor: string,
    endpoint: string,
    body: string,
    headers: Record<string, string>,
  ): Promise<PushOutcome> {
    const timeoutMs = Math.max(500, this.deps.timeoutMs ?? 5000);
    let lastError = "";
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await fetch(endpoint, {
          method: "POST",
          headers,
          body,
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (res.ok) {
          logger.info("Feed push delivered", {
            component: "feed",
            operation: "push.deliver",
            sourceId: "feed/push",
            result: "success",
            actor,
            endpoint,
          });
          return { actor, endpoint, delivered: 1 };
        }
        lastError = `http ${res.status}`;
      } catch (e) {
        lastError = e instanceof Error ? e.message : String(e);
      }
    }
    logger.warn("Feed push delivery failed", {
      component: "feed",
      operation: "push.deliver",
      sourceId: "feed/push",
      result: "failure",
      resultText: lastError,
      actor,
      endpoint,
    });
    return { actor, endpoint, delivered: 0, error: lastError };
  }
}
