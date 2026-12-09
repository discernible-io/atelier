/**
 * Watch update parsing shared by HTTP (PUT /v1/feed/watches) and MCP (watch
 * tool). Semantic validation lives here; storage sanitization in WatchStore.
 */
import { type FeedWatches, emptyWatches } from "../store/watches.js";
import { GateError } from "../types.js";

type DocChecker = {
  get(id: string): unknown; // throws not_found
};

type TeamLister = {
  listAll(): { frontmatter: { id: string; kind: string } }[];
};

export type ParsedWatchesUpdate = {
  watches: FeedWatches;
  rotatePushSecret: boolean;
};

function stringArray(input: unknown, field: string): string[] {
  if (input === undefined) return [];
  if (!Array.isArray(input)) {
    throw new GateError(
      "invalid_document",
      `${field} must be an array of strings`,
    );
  }
  const out: string[] = [];
  for (const raw of input) {
    if (typeof raw !== "string") {
      throw new GateError(
        "invalid_document",
        `${field} entries must be strings`,
      );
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
): ParsedWatchesUpdate {
  const next: FeedWatches = emptyWatches();

  next.docs = stringArray(body.docs, "docs");
  for (const id of next.docs) {
    try {
      service.get(id);
    } catch {
      throw new GateError(
        "invalid_document",
        `watch doc ${id} not found (readable docs only)`,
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

  next.mutes = stringArray(body.mutes, "mutes");

  if (body.push !== undefined) {
    if (body.push === null || typeof body.push !== "object") {
      throw new GateError("invalid_document", "push must be an object");
    }
    const endpoint = (body.push as Record<string, unknown>).endpoint;
    if (endpoint !== undefined && endpoint !== null && endpoint !== "") {
      if (typeof endpoint !== "string" || !/^https?:\/\//i.test(endpoint)) {
        throw new GateError(
          "invalid_document",
          "push.endpoint must be an http(s) URL",
        );
      }
      next.push.endpoint = endpoint;
    }
  }

  const rotate = body.rotate_push_secret === true;

  return { watches: next, rotatePushSecret: rotate };
}

/** Public view — never leaks the HMAC secret itself. */
export function publicWatches(watches: FeedWatches, hasSecret: boolean) {
  return {
    docs: watches.docs,
    teams: watches.teams,
    prefixes: watches.prefixes,
    mutes: watches.mutes,
    push: {
      ...(watches.push.endpoint ? { endpoint: watches.push.endpoint } : {}),
      has_push_secret: hasSecret,
    },
  };
}
