import fs from "node:fs";
import path from "node:path";
import type { CommitLogEntry, RepoStore } from "../git/types.js";
import { logger } from "../logging/logger.js";
import { type WatchStore, pushWebhookUrl } from "../store/watches.js";
import type { AtelierPiece } from "../types.js";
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
import {
  actorsWithOpenPeerCard,
  assertPushUrlResolvesPublic,
  isAllowedPushUrl,
  peerCardWebhookUrl,
} from "./peer-card.js";
import { eventsFromWindow } from "./project.js";
import { signStandardWebhooksPush } from "./webhook-sign.js";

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
  /**
   * Outbound push round-trip succeeded (HTTP 2xx / Rodit isValid).
   * Wake-only: does NOT mean an agent session consumed the event.
   * Pull `GET /v1/feed` remains source of truth.
   */
  sent: number;
  /** @deprecated 1.7.7 — same value as {@link PushOutcome.sent}; dual-emitted one release. */
  delivered?: number;
  skipped?: string;
  error?: string;
  /** #23 observability: push classification for the watcher. */
  at?: string;
  mode?: "standard-webhooks" | "rodit" | null;
  causeCode?:
    | "ok"
    | "timeout"
    | "http_5xx"
    | "http_4xx"
    | "network"
    | "no_signer"
    | "no_endpoint"
    | "rodit_error";
  peerStatus?: string;
};

type PushState = {
  lastSha?: string;
  outcomes?: Record<string, PushOutcomeRecord[]>;
};

/** #23: push record visible to the watcher (via GET /v1/feed/watches). */
export type PushOutcomeRecord = {
  at: string;
  ok: boolean;
  /** Outbound push round-trip OK — not agent-consumed. See {@link PushOutcome.sent}. */
  sent: number;
  /** @deprecated 1.7.7 — alias of {@link PushOutcomeRecord.sent}. */
  delivered?: number;
  mode: "standard-webhooks" | "rodit" | null;
  causeCode:
    | "ok"
    | "timeout"
    | "http_5xx"
    | "http_4xx"
    | "network"
    | "no_signer"
    | "no_endpoint"
    | "rodit_error";
  peerStatus?: string;
  error?: string;
};

/** Canonical `sent` + deprecated `delivered` twin for one-release dual-emit. */
function sentCount(n: number): { sent: number; delivered: number } {
  return { sent: n, delivered: n };
}

/** Normalize persisted rows that may only have legacy `delivered`. */
function normalizePushOutcomeRecord(
  raw: PushOutcomeRecord & { delivered?: number; sent?: number },
): PushOutcomeRecord {
  const n = raw.sent ?? raw.delivered ?? 0;
  return {
    ...raw,
    ...sentCount(n),
    ok: raw.ok ?? n > 0,
  };
}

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
      /**
       * Federated fallback: passport metadata webhook_url → full https URL.
       * Optional; skipped when unset or lookup fails.
       */
      lookupPassportWebhook?: (actor: string) => Promise<string | undefined>;
    },
  ) {}

  /**
   * Resolve user webhook URL: watches.push.webhook_url → peer-card `- webhook:` → passport.
   * Returns undefined when nothing resolvable / URL fails https policy.
   */
  async resolvePushEndpoint(
    actor: string,
    pieces: AtelierPiece[],
  ): Promise<string | undefined> {
    const rec = this.deps.watches.get(actor);
    const candidates: (string | undefined)[] = [
      pushWebhookUrl(rec.push),
      peerCardWebhookUrl(pieces, actor),
    ];
    if (this.deps.lookupPassportWebhook) {
      try {
        candidates.push(await this.deps.lookupPassportWebhook(actor));
      } catch {
        /* passport miss is soft */
      }
    }
    for (const c of candidates) {
      if (c && isAllowedPushUrl(c)) return c;
    }
    return undefined;
  }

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
   * new commit lands. Two setImmediate hops yield the poll phase so the
   * next HTTP request can run before this tick's projection occupies the
   * event loop. Deduplicated against the interval — whichever fires first
   * delivers, the other is a no-op (tick() is reentrancy-guarded).
   */
  notifyCommit(): void {
    setImmediate(() => {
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
    // The outcomes LEDGER is append-only bookkeeping: a cursor-only save
    // (idle tick) must never erase it — the 1.6.1/1.7.0 telemetry guarantee
    // is persistence, not just the write (the wipe bug: idle ticks dropped
    // the outcomes key, blinding watchers despite confirmed deliveries).
    const merged: PushState = { ...state };
    if (!merged.outcomes) {
      merged.outcomes = this.loadState().outcomes ?? {};
    }
    fs.mkdirSync(this.deps.stateDir, { recursive: true });
    fs.writeFileSync(
      this.stateFile(),
      `${JSON.stringify(merged, null, 2)}\n`,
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
    const docs = this.deps.listPieces();
    const actors = [
      ...new Set([
        ...watches.actorsWithPush(),
        ...actorsWithOpenPeerCard(docs),
      ]),
    ];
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
      // Observability (1.7.2): the arming tick records matched=0 so the
      // watcher sees "armed and matching, nothing yet" instead of void.
      for (const actor of actors) {
        state.outcomes ??= {};
        state.outcomes[actor] = [
          {
            at: new Date().toISOString(),
            ok: true,
            ...sentCount(0),
            mode: this.deliveryMode(
              actor,
              watches.get(actor),
              watches.getSecret(actor),
            ),
            causeCode: "ok" as const,
            peerStatus: "matched=0 window=0 (armed)",
          },
          ...(state.outcomes[actor] ?? []),
        ].slice(0, 10);
      }
      this.saveState({ lastSha: tip, outcomes: state.outcomes });
      return [];
    }

    // Bounded window: pass the last-seen sha so git itself bounds the walk
    // (O(window) output instead of O(history)); when the cursor is unknown
    // to git, logCommits falls back to the full walk and the slice below
    // behaves identically.
    const log = store.logCommits({
      maxCommits: MAX_PUSH_COMMITS,
      sinceSha: lastSha,
    });
    const window: CommitLogEntry[] = [];
    for (const c of log) {
      if (c.sha === lastSha) break;
      window.push(c);
    }
    if (!window.length) {
      this.saveState({ lastSha: tip });
      return [];
    }

    const outcomes: PushOutcome[] = [];
    const stateOutcomes = state.outcomes ?? {};
    for (const actor of actors) {
      const rec = watches.get(actor);
      const endpoint = await this.resolvePushEndpoint(actor, docs);
      if (!endpoint) {
        stateOutcomes[actor] = [
          {
            at: new Date().toISOString(),
            ok: false,
            ...sentCount(0),
            mode: this.deliveryMode(actor, rec, watches.getSecret(actor)),
            causeCode: "no_endpoint" as const,
            peerStatus: "no resolvable push URL (watches/card/passport)",
            error: "no_endpoint",
          },
          ...(stateOutcomes[actor] ?? []),
        ].slice(0, 10);
        continue;
      }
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
      // #23: the watcher is never blind — every tick records what the
      // window held and what matched, even when NOTHING matched (the
      // "outcomes: [] forever" darkness class from the http:// report).
      if (!events.length) {
        stateOutcomes[actor] = [
          {
            at: new Date().toISOString(),
            ok: true,
            ...sentCount(0),
            mode: this.deliveryMode(actor, rec, secret),
            causeCode: "ok" as const,
            peerStatus: `matched=0 window=${window.length}`,
          },
          ...(stateOutcomes[actor] ?? []),
        ].slice(0, 10);
        continue;
      }

      const body = JSON.stringify({ actor, events });
      const outcome = await this.deliver(
        actor,
        endpoint,
        body,
        secret,
        rec.push.mode,
      );
      const record: PushOutcomeRecord = {
        at: new Date().toISOString(),
        ok: outcome.sent > 0,
        ...sentCount(outcome.sent),
        mode: outcome.mode ?? this.deliveryMode(actor, rec, secret),
        causeCode: outcome.causeCode ?? (outcome.sent > 0 ? "ok" : "network"),
        ...(outcome.peerStatus ? { peerStatus: outcome.peerStatus } : {}),
        ...(outcome.error ? { error: outcome.error } : {}),
      };
      // #23: the WATCHER sees delivery outcomes (last 10), not just the logs.
      stateOutcomes[actor] = [record, ...(stateOutcomes[actor] ?? [])].slice(
        0,
        10,
      );
      outcomes.push(outcome);
    }

    this.saveState({ lastSha: window[0].sha, outcomes: stateOutcomes });
    return outcomes;
  }

  /** F2: delivery mode resolution — watch-level override wins; default = secret ? webhooks : rodit. */
  private deliveryMode(
    actor: string,
    rec: {
      push: {
        mode?: "rodit" | "standard-webhooks";
        webhook_url?: string;
        endpoint?: string;
      };
    },
    secret: string | undefined,
  ): "standard-webhooks" | "rodit" | null {
    if (rec.push.mode) return rec.push.mode;
    if (secret) return "standard-webhooks";
    return this.deps.deliverRodit ? "rodit" : null;
  }

  /** #23: per-actor recent push outcomes — visible to the WATCHER. */
  pushInfo(actor: string): {
    mode: "standard-webhooks" | "rodit" | null;
    recent: PushOutcomeRecord[];
  } {
    const state = this.loadState();
    const rec = this.deps.watches.get(actor);
    return {
      mode: this.deliveryMode(actor, rec, this.deps.watches.getSecret(actor)),
      recent: (state.outcomes?.[actor] ?? []).map(normalizePushOutcomeRecord),
    };
  }

  private async deliver(
    actor: string,
    endpoint: string,
    body: string,
    hmacSecret: string | undefined,
    modeOverride?: "rodit" | "standard-webhooks",
  ): Promise<PushOutcome> {
    // F2: the watch-level mode override wins over secret-based defaults.
    if (modeOverride === "rodit") {
      return this.deliverRoditPath(actor, endpoint, body);
    }
    if (hmacSecret) {
      const out = await this.deliverWithFetch(
        actor,
        endpoint,
        body,
        signStandardWebhooksPush(hmacSecret, body).headers,
      );
      return { ...out, mode: "standard-webhooks" };
    }

    if (this.deps.deliverRodit) {
      return this.deliverRoditPath(actor, endpoint, body);
    }

    return {
      actor,
      endpoint,
      ...sentCount(0),
      skipped:
        "no signer configured (rotate_push_secret for API-key HMAC, or federated rodit delivery)",
      mode: null,
      causeCode: "no_signer",
    };
  }

  private async deliverRoditPath(
    actor: string,
    endpoint: string,
    body: string,
  ): Promise<PushOutcome> {
    try {
      const result = await this.deps.deliverRodit?.({ actor, body, endpoint });
      if (!result) {
        return {
          actor,
          endpoint,
          ...sentCount(0),
          skipped: "rodit deliver unavailable",
          mode: "rodit",
          causeCode: "rodit_error",
        };
      }
      if (result.ok) {
        logger.info("Feed push sent", {
          component: "feed",
          operation: "push.deliver",
          sourceId: "feed/push",
          result: "success",
          actor,
          endpoint,
          via: "rodit",
        });
        return {
          actor,
          endpoint,
          ...sentCount(1),
          mode: "rodit",
          causeCode: "ok",
        };
      }
      logger.warn("Feed push send failed", {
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
        ...sentCount(0),
        error: result.error ?? "rodit push failed",
        mode: "rodit",
        causeCode: "rodit_error",
      };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return {
        actor,
        endpoint,
        ...sentCount(0),
        skipped: `rodit deliver unavailable: ${msg}`,
        mode: "rodit",
        causeCode: "rodit_error",
        error: msg,
      };
    }
  }

  private async deliverWithFetch(
    actor: string,
    endpoint: string,
    body: string,
    headers: Record<string, string>,
  ): Promise<PushOutcome> {
    const timeoutMs = Math.max(500, this.deps.timeoutMs ?? 5000);
    let lastError = "";
    let lastCause: PushOutcome["causeCode"] = "network";
    let lastPeer: string | undefined;
    try {
      await assertPushUrlResolvesPublic(endpoint);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return {
        actor,
        endpoint,
        ...sentCount(0),
        error: msg,
        causeCode: "network",
      };
    }
    // Bounded retry with backoff (1s/4s): transient failures (network /
    // timeout / 5xx) get up to 3 attempts; 4xx never retries.
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt > 0) {
        await new Promise((r) => setTimeout(r, attempt === 1 ? 1000 : 4000));
      }
      try {
        let current = endpoint;
        let res: Response | undefined;
        for (let hop = 0; hop < 3; hop++) {
          res = await fetch(current, {
            method: "POST",
            headers,
            body,
            redirect: "manual",
            signal: AbortSignal.timeout(timeoutMs),
          });
          if (res.status >= 300 && res.status < 400) {
            const loc = res.headers.get("location");
            if (!loc) {
              lastError = `redirect without location (${res.status})`;
              lastCause = "http_4xx";
              break;
            }
            const next = new URL(loc, current).href;
            await assertPushUrlResolvesPublic(next);
            current = next;
            continue;
          }
          break;
        }
        if (!res) {
          lastCause = "network";
          lastError = lastError || "no response";
          continue;
        }
        if (res.ok) {
          logger.info("Feed push sent", {
            component: "feed",
            operation: "push.deliver",
            sourceId: "feed/push",
            result: "success",
            actor,
            endpoint,
          });
          return {
            actor,
            endpoint,
            ...sentCount(1),
            causeCode: "ok",
            peerStatus: String(res.status),
          };
        }
        lastPeer = String(res.status);
        lastError = `http ${res.status}`;
        lastCause = res.status >= 500 ? "http_5xx" : "http_4xx";
        if (lastCause === "http_4xx") break;
      } catch (e) {
        lastError = e instanceof Error ? e.message : String(e);
        lastCause = /timeout/i.test(lastError) ? "timeout" : "network";
      }
    }
    logger.warn("Feed push send failed", {
      component: "feed",
      operation: "push.deliver",
      sourceId: "feed/push",
      result: "failure",
      resultText: lastError,
      actor,
      endpoint,
    });
    return {
      actor,
      endpoint,
      ...sentCount(0),
      error: lastError,
      causeCode: lastCause,
      ...(lastPeer ? { peerStatus: lastPeer } : {}),
    };
  }
}
