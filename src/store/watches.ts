/**
 * Per-actor feed subscription state, stored as one JSON file on the data
 * mount. This is the ONLY persisted feed state, and it is advisory-only:
 * the pull feed's cursor is always client-supplied (see A10). Watches are
 * private coordination state (my subscriptions), not shared workshop
 * pieces — hence a sidecar, not frontmatter.
 *
 * Durability (bug chef-pogo-folic): every mutation is serialized through an
 * in-process write chain and written ATOMICALLY (tmp + rename), so a
 * concurrent GET can never observe a torn file and concurrent PUTs can
 * never lose another actor's record. A `.bak` copy is kept: if the main
 * file is ever unreadable, reads fall back to it (loudly logged) instead
 * of masquerading as an empty store — an empty view is then never
 * persisted by a subsequent write. The data mount itself persists across
 * deploys (bind mount; the deploy script only chowns/relabels it).
 *
 * Relevance model (all other subscription state is derived at read time):
 * - touched: any piece whose commit history includes the actor (derived from git)
 * - owned:   pieces the actor currently owns (derived from current state)
 * - pieces:  explicit piece-id watches (works before first touch)
 * - teams:   team watches — match current AND future pieces of the team (A2)
 * - prefixes: summary-prefix watches — `[topic]` convention on Summary lines
 * - actors:  feed commits authored by these allowlisted actor ids (any piece)
 * - mutes:   unwatch — suppress pieces that touched/owned would otherwise match
 * - push:    best-effort user webhook URL (signed; see src/feed/push.ts)
 */
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { logger } from "../logging/logger.js";

export type FeedPush = {
  /**
   * User wake/webhook URL (federated RODIT `webhook_url` / peer-card `- webhook:`).
   * Prefer this name over legacy `endpoint`.
   */
  webhook_url?: string;
  /** @deprecated Use `webhook_url`. Accepted on read/write for compatibility. */
  endpoint?: string;
  /** Force delivery mode; default = secret ? standard-webhooks : rodit. */
  mode?: "rodit" | "standard-webhooks";
};

export type FeedWatches = {
  pieces: string[];
  teams: string[];
  prefixes: string[];
  /** Allowlisted actor ids — include commits where git actor matches (read-path filter). */
  actors: string[];
  mutes: string[];
  push: FeedPush;
};

/** Canonical user webhook URL from a push object (webhook_url wins over legacy endpoint). */
export function pushWebhookUrl(push: FeedPush | undefined): string | undefined {
  const url = push?.webhook_url?.trim() || push?.endpoint?.trim();
  return url || undefined;
}

function sanitizePush(push: FeedPush | undefined): FeedPush {
  const url = pushWebhookUrl(push);
  return {
    ...(url ? { webhook_url: url } : {}),
    ...(push?.mode === "rodit" || push?.mode === "standard-webhooks"
      ? { mode: push.mode }
      : {}),
  };
}

type ActorRecord = { watches: FeedWatches; hmacSecret?: string };

type WatchFile = { actors: Record<string, ActorRecord> };

export function emptyWatches(): FeedWatches {
  return {
    pieces: [],
    teams: [],
    prefixes: [],
    actors: [],
    mutes: [],
    push: {},
  };
}

function sanitizeStringArray(input: unknown): string[] {
  if (!Array.isArray(input)) return [];
  const out: string[] = [];
  for (const raw of input) {
    if (typeof raw !== "string") continue;
    const v = raw.trim();
    if (v && !out.includes(v)) out.push(v);
  }
  return out;
}

export class WatchStore {
  private readonly file: string;
  private readonly bakFile: string;
  /** Serializes all read-modify-write mutations (single gate process). */
  private writeChain: Promise<unknown> = Promise.resolve();

  constructor(private readonly dir: string) {
    fs.mkdirSync(dir, { recursive: true });
    this.file = path.join(dir, "watches.json");
    this.bakFile = path.join(dir, "watches.json.bak");
  }

  private read(): WatchFile {
    for (const f of [this.file, this.bakFile]) {
      if (!fs.existsSync(f)) continue;
      try {
        const parsed = JSON.parse(fs.readFileSync(f, "utf8")) as WatchFile;
        if (parsed && typeof parsed === "object" && parsed.actors) {
          if (f === this.bakFile) {
            logger.warn("watches.json unreadable — serving from backup", {
              component: "watches",
              operation: "store.read",
              sourceId: "store/watches",
              result: "failure",
              resultText: "main file unreadable; backup served (write to heal)",
            });
          }
          return parsed;
        }
      } catch {
        /* try next source */
      }
    }
    return { actors: {} };
  }

  private writeAtomic(data: WatchFile): void {
    const tmp = `${this.file}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, "utf8");
    fs.renameSync(tmp, this.file);
    try {
      fs.copyFileSync(this.file, this.bakFile);
    } catch {
      /* backup is best-effort */
    }
  }

  /** Serialize a read-modify-write mutation against all others. */
  private mutate<T>(fn: () => T): Promise<T> {
    const next = this.writeChain.then(fn, fn);
    this.writeChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  /** Sanitized view; missing fields fall back to empty watches. */
  get(actor: string): FeedWatches {
    const rec = this.read().actors[actor];
    if (!rec) return emptyWatches();
    const w = rec.watches ?? emptyWatches();
    return {
      pieces: sanitizeStringArray(w.pieces),
      teams: sanitizeStringArray(w.teams),
      prefixes: sanitizeStringArray(w.prefixes),
      actors: sanitizeStringArray(w.actors),
      mutes: sanitizeStringArray(w.mutes),
      push: sanitizePush(w.push),
    };
  }

  /** Persist a full replacement of the actor's watch arrays + push webhook URL. */
  set(actor: string, watches: FeedWatches): Promise<FeedWatches> {
    return this.mutate(() => {
      const data = this.read();
      const prev = data.actors[actor];
      const clean: FeedWatches = {
        pieces: sanitizeStringArray(watches.pieces),
        teams: sanitizeStringArray(watches.teams),
        prefixes: sanitizeStringArray(watches.prefixes),
        actors: sanitizeStringArray(watches.actors),
        mutes: sanitizeStringArray(watches.mutes),
        push: sanitizePush(watches.push),
      };
      data.actors[actor] = {
        watches: clean,
        ...(prev?.hmacSecret ? { hmacSecret: prev.hmacSecret } : {}),
      };
      this.writeAtomic(data);
      return clean;
    });
  }

  /** Mint a new per-agent HMAC push secret (returns it exactly once). */
  rotateSecret(actor: string): Promise<string> {
    return this.mutate(() => {
      const data = this.read();
      const rec = data.actors[actor] ?? { watches: emptyWatches() };
      const secret = randomBytes(32).toString("hex");
      rec.hmacSecret = secret;
      data.actors[actor] = rec;
      this.writeAtomic(data);
      return secret;
    });
  }

  /** F2: clear a legacy/rotated-secret pin — the actor falls back to RODiT delivery. */
  clearSecret(actor: string): Promise<void> {
    return this.mutate(() => {
      const data = this.read();
      const rec = data.actors[actor];
      if (rec) {
        rec.hmacSecret = undefined;
        data.actors[actor] = rec;
        this.writeAtomic(data);
      }
    });
  }

  hasSecret(actor: string): boolean {
    return Boolean(this.read().actors[actor]?.hmacSecret);
  }

  /**
   * Actors armed for push from watches alone: webhook_url set, or mode=rodit
   * (URL may resolve from peer-card / passport). Peer-card arming is merged
   * in FeedPusher.
   */
  actorsWithPush(): string[] {
    return Object.entries(this.read().actors)
      .filter(([, rec]) => {
        const push = rec.watches?.push;
        return Boolean(pushWebhookUrl(push)) || push?.mode === "rodit";
      })
      .map(([actor]) => actor);
  }

  getSecret(actor: string): string | undefined {
    return this.read().actors[actor]?.hmacSecret;
  }

  /**
   * Add a piece id to watches unless muted (idempotent).
   * Runs synchronously so create/PATCH can observe the subscription immediately;
   * still returns a Promise for callers that await.
   */
  addPieceWatch(actor: string, pieceId: string): Promise<FeedWatches> {
    return Promise.resolve(this.addPieceWatchSync(actor, pieceId));
  }

  addPieceWatchSync(actor: string, pieceId: string): FeedWatches {
    const data = this.read();
    const rec = data.actors[actor] ?? { watches: emptyWatches() };
    const w = rec.watches ?? emptyWatches();
    if (w.mutes.includes(pieceId)) return w;
    const pieces = sanitizeStringArray(w.pieces);
    if (!pieces.includes(pieceId)) pieces.push(pieceId);
    const clean: FeedWatches = { ...w, pieces };
    data.actors[actor] = {
      watches: clean,
      ...(rec.hmacSecret ? { hmacSecret: rec.hmacSecret } : {}),
    };
    this.writeAtomic(data);
    return clean;
  }

  /** Remove a piece id from explicit watches (idempotent; does not touch mutes). */
  removePieceWatch(actor: string, pieceId: string): Promise<FeedWatches> {
    return Promise.resolve(this.removePieceWatchSync(actor, pieceId));
  }

  removePieceWatchSync(actor: string, pieceId: string): FeedWatches {
    const data = this.read();
    const rec = data.actors[actor];
    if (!rec?.watches) return emptyWatches();
    const w = rec.watches;
    const pieces = sanitizeStringArray(w.pieces).filter((p) => p !== pieceId);
    const clean: FeedWatches = { ...w, pieces };
    data.actors[actor] = {
      watches: clean,
      ...(rec.hmacSecret ? { hmacSecret: rec.hmacSecret } : {}),
    };
    this.writeAtomic(data);
    return clean;
  }

  /**
   * Drop a piece id from every actor's pieces[] (Closed auto-prune).
   * Idempotent; best-effort single atomic rewrite.
   */
  removePieceFromAllActorsSync(pieceId: string): number {
    const data = this.read();
    let touched = 0;
    for (const [actor, rec] of Object.entries(data.actors)) {
      if (!rec?.watches) continue;
      const before = sanitizeStringArray(rec.watches.pieces);
      if (!before.includes(pieceId)) continue;
      const pieces = before.filter((p) => p !== pieceId);
      data.actors[actor] = {
        watches: { ...rec.watches, pieces },
        ...(rec.hmacSecret ? { hmacSecret: rec.hmacSecret } : {}),
      };
      touched += 1;
    }
    if (touched > 0) this.writeAtomic(data);
    return touched;
  }

  /**
   * Boot / migration: drop every id for which `isClosed` is true from all
   * actors' pieces[]. Clears pre-deploy Closed leftovers that transition
   * prune never saw. Returns counts for logging.
   */
  pruneClosedPiecesSync(isClosed: (pieceId: string) => boolean): {
    actorsTouched: number;
    idsRemoved: number;
  } {
    const data = this.read();
    let actorsTouched = 0;
    let idsRemoved = 0;
    for (const [actor, rec] of Object.entries(data.actors)) {
      if (!rec?.watches) continue;
      const before = sanitizeStringArray(rec.watches.pieces);
      const pieces = before.filter((id) => {
        if (!isClosed(id)) return true;
        idsRemoved += 1;
        return false;
      });
      if (pieces.length === before.length) continue;
      data.actors[actor] = {
        watches: { ...rec.watches, pieces },
        ...(rec.hmacSecret ? { hmacSecret: rec.hmacSecret } : {}),
      };
      actorsTouched += 1;
    }
    if (actorsTouched > 0) this.writeAtomic(data);
    return { actorsTouched, idsRemoved };
  }
}
