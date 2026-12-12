/**
 * Watch update parsing shared by HTTP (PUT /v1/feed/watches) and MCP (watch
 * tool). Semantic validation lives here; storage sanitization in WatchStore.
 */
import { type FeedWatches, emptyWatches } from "../store/watches.js";
import { GateError } from "../types.js";

export type WatchesParseOptions = {
  /** ATELIER_USERS allowlist — each actors[] entry must be listed. */
  knownActors?: ReadonlySet<string>;
};

type DocChecker = {
  get(id: string): unknown; // throws not_found
};

type TeamLister = {
  listAll(): { frontmatter: { id: string; kind: string } }[];
};

export type ParsedWatchesUpdate = {
  watches: FeedWatches;
  rotatePushSecret: boolean;
  clearPushSecret?: boolean;
};

function stringArray(input: unknown, field: string): string[] {
  if (input === undefined) return [];
  if (!Array.isArray(input)) {
    throw new GateError(
      "invalid_piece",
      `${field} must be an array of strings`,
    );
  }
  const out: string[] = [];
  for (const raw of input) {
    if (typeof raw !== "string") {
      throw new GateError("invalid_piece", `${field} entries must be strings`);
    }
    const v = raw.trim();
    if (!v) continue;
    if (!out.includes(v)) out.push(v);
  }
  return out;
}

/**
 * Full-replacement semantics: arrays replace prior state; omitting a field
 * clears it. `current` is only consulted to keep unchanged fields when the
 * caller sends a partial object.
 */
export function parseWatchesUpdate(
  service: DocChecker & TeamLister,
  body: Record<string, unknown>,
  opts: WatchesParseOptions = {},
): ParsedWatchesUpdate {
  const next: FeedWatches = emptyWatches();

  next.pieces = stringArray(body.pieces, "pieces");
  for (const id of next.pieces) {
    try {
      service.get(id);
    } catch {
      throw new GateError(
        "invalid_piece",
        `watch piece ${id} not found (readable pieces only)`,
        400,
      );
    }
  }

  next.teams = stringArray(body.teams, "teams");
  if (next.teams.length) {
    const teamIds = new Set(
      service
        .listAll()
        .filter((d) => d.frontmatter.kind === "team")
        .map((d) => d.frontmatter.id),
    );
    for (const t of next.teams) {
      if (!teamIds.has(t)) {
        throw new GateError(
          "unknown_team",
          `watch team "${t}" does not exist as kind:team`,
          400,
        );
      }
    }
  }

  next.prefixes = stringArray(body.prefixes, "prefixes");

  next.actors = stringArray(body.actors, "actors");
  if (next.actors.length && opts.knownActors) {
    for (const a of next.actors) {
      if (!opts.knownActors.has(a)) {
        throw new GateError(
          "unknown_actor",
          `watch actor "${a}" is not in ATELIER_USERS`,
          400,
        );
      }
    }
  }

  next.mutes = stringArray(body.mutes, "mutes");

  if (body.push !== undefined) {
    if (body.push === null || typeof body.push !== "object") {
      throw new GateError("invalid_piece", "push must be an object");
    }
    const pushBody = body.push as Record<string, unknown>;
    const endpoint = pushBody.endpoint;
    // F2 (placement freedom): honor clear_push_secret at EITHER level.
    const clearAtPushLevel = pushBody.clear_push_secret === true;
    if (body.clear_push_secret !== true && clearAtPushLevel) {
      body.clear_push_secret = true;
    }
    if (endpoint !== undefined && endpoint !== null && endpoint !== "") {
      if (typeof endpoint !== "string" || !/^https?:\/\//i.test(endpoint)) {
        throw new GateError(
          "invalid_piece",
          "push.endpoint must be an https URL — the envelope is signed but the payload is not encrypted, so plaintext http is not supported (loopback receivers excepted); for no-public-endpoint setups use RODiT delivery",
        );
      }
      // https-only (operator ruling 12-11): reject non-loopback http://.
      let host = "";
      try {
        host = new URL(endpoint).hostname;
      } catch {
        /* regex above guarantees a URL */
      }
      const loopback =
        host === "127.0.0.1" || host === "localhost" || host === "::1";
      if (!/^https:\/\//i.test(endpoint) && !loopback) {
        throw new GateError(
          "invalid_piece",
          `push.endpoint ${endpoint} is http:// — only https:// is supported (loopback receivers excepted). Use https, or RODiT delivery`,
          400,
        );
      }
      next.push.endpoint = endpoint;
    }
    // F2: force the delivery mode (rodit | standard-webhooks).
    const mode = pushBody.mode;
    if (mode !== undefined && mode !== null && mode !== "") {
      if (mode !== "rodit" && mode !== "standard-webhooks") {
        throw new GateError(
          "invalid_piece",
          "push.mode must be 'rodit' or 'standard-webhooks'",
        );
      }
      next.push.mode = mode;
    }
    if (body.clear_push_secret === true) {
      // F2: the legacy-secret pin is released here (route performs it after
      // the watch update lands).
      next.push.mode = next.push.mode ?? "rodit";
    }
  }

  const rotate = body.rotate_push_secret === true;
  const clearSecret = body.clear_push_secret === true;

  return {
    watches: next,
    rotatePushSecret: rotate,
    clearPushSecret: clearSecret,
  };
}

/** Public view — never leaks the HMAC secret itself. */
export function publicWatches(watches: FeedWatches, hasSecret: boolean) {
  return {
    pieces: watches.pieces,
    teams: watches.teams,
    prefixes: watches.prefixes,
    actors: watches.actors,
    mutes: watches.mutes,
    push: {
      ...(watches.push.endpoint ? { endpoint: watches.push.endpoint } : {}),
      ...(watches.push.mode ? { mode: watches.push.mode } : {}),
      has_push_secret: hasSecret,
    },
  };
}
