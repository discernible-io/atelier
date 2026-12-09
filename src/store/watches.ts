import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * Per-actor feed subscription state, stored as one JSON file on the data
 * mount. This is the ONLY persisted feed state, and it is advisory-only:
 * the pull feed's cursor is always client-supplied (see A10). Watches are
 * private coordination state (my subscriptions), not shared workshop
 * documents — hence a sidecar, not frontmatter.
 *
 * Relevance model (all other subscription state is derived at read time):
 * - touched: any doc whose commit history includes the actor (derived from git)
 * - owned:   docs the actor currently owns (derived from current state)
 * - docs:    explicit doc watches (works before first touch)
 * - teams:   team watches — match current AND future docs of the team (A2)
 * - prefixes: summary-prefix watches — `[topic]` convention on Summary lines
 * - mutes:   unwatch — suppress docs that touched/owned would otherwise match
 * - push:    best-effort webhook endpoint (signed; see src/feed/push.ts)
 */
export type FeedWatches = {
  docs: string[];
  teams: string[];
  prefixes: string[];
  mutes: string[];
  push: { endpoint?: string };
};

type ActorRecord = { watches: FeedWatches; hmacSecret?: string };

type WatchFile = { actors: Record<string, ActorRecord> };

export function emptyWatches(): FeedWatches {
  return { docs: [], teams: [], prefixes: [], mutes: [], push: {} };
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

  constructor(private readonly dir: string) {
    fs.mkdirSync(dir, { recursive: true });
    this.file = path.join(dir, "watches.json");
  }

  private read(): WatchFile {
    if (!fs.existsSync(this.file)) return { actors: {} };
    try {
      const parsed = JSON.parse(
        fs.readFileSync(this.file, "utf8"),
      ) as WatchFile;
      if (!parsed || typeof parsed !== "object" || !parsed.actors) {
        return { actors: {} };
      }
      return parsed;
    } catch {
      return { actors: {} };
    }
  }

  private write(data: WatchFile): void {
    fs.writeFileSync(this.file, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  }

  /** Sanitized view; missing fields fall back to empty watches. */
  get(actor: string): FeedWatches {
    const rec = this.read().actors[actor];
    if (!rec) return emptyWatches();
    const w = rec.watches ?? emptyWatches();
    return {
      docs: sanitizeStringArray(w.docs),
      teams: sanitizeStringArray(w.teams),
      prefixes: sanitizeStringArray(w.prefixes),
      mutes: sanitizeStringArray(w.mutes),
      push: {
        ...(w.push?.endpoint ? { endpoint: w.push.endpoint } : {}),
      },
    };
  }

  /** Persist a full replacement of the actor's watch arrays + push endpoint. */
  set(actor: string, watches: FeedWatches): FeedWatches {
    const data = this.read();
    const prev = data.actors[actor];
    const clean: FeedWatches = {
      docs: sanitizeStringArray(watches.docs),
      teams: sanitizeStringArray(watches.teams),
      prefixes: sanitizeStringArray(watches.prefixes),
      mutes: sanitizeStringArray(watches.mutes),
      push: {
        ...(watches.push?.endpoint ? { endpoint: watches.push.endpoint } : {}),
      },
    };
    data.actors[actor] = {
      watches: clean,
      ...(prev?.hmacSecret ? { hmacSecret: prev.hmacSecret } : {}),
    };
    this.write(data);
    return clean;
  }

  /** Mint a new per-agent HMAC push secret (returns it exactly once). */
  rotateSecret(actor: string): string {
    const data = this.read();
    const rec = data.actors[actor] ?? { watches: emptyWatches() };
    const secret = randomBytes(32).toString("hex");
    rec.hmacSecret = secret;
    data.actors[actor] = rec;
    this.write(data);
    return secret;
  }

  hasSecret(actor: string): boolean {
    return Boolean(this.read().actors[actor]?.hmacSecret);
  }

  /** Actors with a push endpoint configured — the push tail's worklist. */
  actorsWithPush(): string[] {
    return Object.entries(this.read().actors)
      .filter(([, rec]) => Boolean(rec.watches?.push?.endpoint))
      .map(([actor]) => actor);
  }

  getSecret(actor: string): string | undefined {
    return this.read().actors[actor]?.hmacSecret;
  }
}
