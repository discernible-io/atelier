/**
 * Feed projection — turns the gate's git history into per-agent typed events.
 *
 * The gate already linearizes every mutation into exactly one first-parent
 * commit on main with an `Actor:` trailer (base_sha CAS + pre-receive hook).
 * That history IS the append-only ordered event log; this module is a
 * read-time projection of it. No feed state is stored server-side: the
 * cursor is the client's `since` commit sha, and events are redeliverable
 * by construction (A5/A10).
 *
 * Event envelope per (commit × changed doc path):
 * - seq/tip: the commit sha (== the base_sha needed to act immediately, A9)
 * - at/by:   commit date + `Actor:` trailer (JWT-derived attribution)
 * - type:    create | deleted (name-status A/D, A4) else the newest
 *            frontmatter event added, else claim (owner changed), else patch
 * - changed_fields: frontmatter/body diff between commit and parent (A1)
 * - team/summary: doc state at event time (watch matching + triage)
 *
 * `due_passed` is a derived event computed at query time for in-scope docs
 * whose due_date has slipped (A11) — no cron, no storage.
 */
import { commitHasFilesignTrailer } from "../docs/filesign.js";
import { parsePiece } from "../docs/parse.js";
import type { CommitLogEntry, HistoryEntry, RepoStore } from "../git/types.js";
import type { FeedWatches } from "../store/watches.js";
import type { AtelierPiece, Frontmatter, PieceBody } from "../types.js";

type FeedEventType =
  | "create"
  | "claim"
  | "handover"
  | "patch"
  | "success"
  | "abandon"
  | "duplicate"
  | "communicate"
  | "unsatisfactory"
  | "deleted"
  | "restored"
  | "due_passed";

type FeedEvent = {
  /** Resume cursor component: the commit sha (derived events use `due:<id>`). */
  seq: string;
  at: string;
  by: string;
  type: FeedEventType;
  piece: string;
  path: string;
  /** Doc team at event time (null for tombstones without a parent blob). */
  team: string | null;
  /** Tip at event time == base_sha for immediate claim/patch (A9). */
  tip: string;
  changed_fields: string[];
  summary: string;
  /** Close reason at event time (deleted/restored events; from the parent blob). */
  close_reason?: string | null;
  /** True for query-time derived events (due_passed). */
  derived?: boolean;
  /**
   * True when the doc content at event time failed to parse — the mutation
   * still surfaces (awareness never trails), but the envelope cannot carry
   * team/summary. Pair with the `broken` list on GET /v1/pieces.
   */
  unparseable?: boolean;
  /** True when the commit carries a Filesign signature trailer (verify via
   * GET /v1/pieces/{id}/attestations — any user, offline-first). Always
   * present on commit events; derived events send false. */
  attested: boolean;
  /** Doc scope tag at event time (I-1: exact client-side stream filtering). */
  scope?: string | null;
};

export type FeedScope = "mine" | "watched" | "all";

export type FeedProjection = {
  // re-exported for feed/wait.ts (the shared wait loop consumer)
  /** Oldest → newest. */
  events: FeedEvent[];
  /**
   * Resume cursor: last real event's commit sha. On rewind this is
   * `oldest_available` — never the invalid echoed cursor (loop prevention).
   */
  next: string;
  /** `since` is not part of main's history: do exactly one full re-diff. */
  rewind: { oldest_available: string } | null;
};

type FeedScopeState = {
  scope: FeedScope;
  actor: string;
  watches: FeedWatches;
  /** Paths with any commit by the actor (A3 auto-subscribe, derived). */
  touched: Set<string>;
  /** Doc ids the actor currently owns. */
  owned: Set<string>;
};

export const MAX_WALK_COMMITS = 5000; // re-exported: feed/health deep mode is a named consumer

function feedPieceIdFromPath(path: string): string {
  const base = path.split("/").pop() ?? path;
  return base.endsWith(".md") ? base.slice(0, -3) : base;
}

function isDocPath(path: string): boolean {
  return (
    (path.startsWith("work/") || path.startsWith("teams/")) &&
    path.endsWith(".md")
  );
}

function parseFm(
  raw: string | null,
): { fm: Frontmatter; body: PieceBody; summary: string } | null {
  if (raw === null) return null;
  try {
    const doc = parsePiece("", raw);
    return { fm: doc.frontmatter, body: doc.body, summary: doc.body.summary };
  } catch {
    return null;
  }
}

export function diffChangedFields(
  prev: Frontmatter | null,
  next: Frontmatter,
  prevBody: PieceBody | null,
  nextBody: PieceBody | null,
): string[] {
  const fields: string[] = [];
  const scalarKeys: (keyof Frontmatter)[] = [
    "status",
    "close_reason",
    "owner",
    "beneficiary",
    "team",
    "due_date",
    "time",
    "approved_by",
    "inspired_by",
    "duplicate_of",
  ];
  if (!prev) return fields;
  for (const k of scalarKeys) {
    if (prev[k] !== next[k]) fields.push(k);
  }
  const bodyPairs: [string, keyof PieceBody][] = [
    ["summary", "summary"],
    ["success_criteria", "successCriteria"],
    ["notes", "notes"],
    ["links", "links"],
  ];
  for (const [name, key] of bodyPairs) {
    if (!prevBody || !nextBody) continue;
    if (prevBody[key] !== nextBody[key]) fields.push(name);
  }
  return fields;
}

/** Latest state triple for relevance + envelope, resolving tombstones via parent blob. */
function docStateAt(
  store: RepoStore,
  commit: CommitLogEntry,
  path: string,
  status: "A" | "M" | "D",
): { fm: Frontmatter; body: PieceBody; summary: string } | null {
  if (status === "D") {
    return parseFm(store.showFile(`${commit.sha}^`, path));
  }
  return parseFm(store.showFile(commit.sha, path));
}

/** True when this commit newly closed the piece as Communicated. */
function isNewCommunicatedClose(
  prev: Frontmatter | null,
  next: Frontmatter | null,
  changeStatus: "A" | "M" | "D",
): boolean {
  if (changeStatus !== "M" || !next) return false;
  if (next.status !== "Closed" || next.close_reason !== "Communicated") {
    return false;
  }
  return !(prev?.status === "Closed" && prev.close_reason === "Communicated");
}

function newestAddedEventType(
  prev: Frontmatter | null,
  next: Frontmatter,
): FeedEventType | null {
  const seen = new Set(
    (prev?.events ?? []).map((e) => `${e.at}|${e.by}|${e.type}`),
  );
  for (let i = next.events.length - 1; i >= 0; i--) {
    const e = next.events[i];
    if (!seen.has(`${e.at}|${e.by}|${e.type}`)) {
      return e.type as FeedEventType;
    }
  }
  return null;
}

function isRelevant(
  state: { fm: Frontmatter; summary: string } | null,
  path: string,
  id: string,
  ctx: FeedScopeState,
  commitActor?: string | null,
  prev?: { fm: Frontmatter; summary: string } | null,
): boolean {
  if (ctx.scope === "all") return true;
  if (ctx.watches.mutes.includes(id)) return false;
  if (
    commitActor &&
    ctx.watches.actors.length > 0 &&
    ctx.watches.actors.includes(commitActor)
  ) {
    return true;
  }
  if (ctx.scope === "mine") {
    if (ctx.touched.has(path)) return true;
    if (ctx.owned.has(id)) return true;
  }
  if (ctx.watches.pieces.includes(id)) return true;
  if (!state) return false;
  if (state.fm.team && ctx.watches.teams.includes(state.fm.team)) return true;
  // Departure (I1 matrix): a patch that moved the piece OUT of a watched
  // team notifies the OLD team's watchers too (arrival = current team).
  if (
    prev?.fm.team &&
    prev.fm.team !== state.fm.team &&
    ctx.watches.teams.includes(prev.fm.team)
  ) {
    return true;
  }
  if (
    state.summary &&
    ctx.watches.prefixes.some((p) => state.summary.startsWith(p))
  ) {
    return true;
  }
  return false;
}

/**
 * Project a window of commits (oldest → newest, exclusive of sinceSha) into
 * relevant events for one actor. Shared by the pull feed and the push tail.
 */
export function eventsFromWindow(
  store: RepoStore,
  window: CommitLogEntry[],
  docs: AtelierPiece[],
  actor: string,
  watches: FeedWatches,
  scope: FeedScope,
  limit: number,
): FeedEvent[] {
  const owned = new Set(
    docs
      .filter((d) => d.frontmatter.owner === actor)
      .map((d) => d.frontmatter.id),
  );
  const ctx: FeedScopeState = {
    scope,
    actor,
    watches,
    touched:
      scope === "all" ? new Set() : new Set(store.pathsTouchedByActor(actor)),
    owned,
  };

  const events: FeedEvent[] = [];
  const seenSeqDoc = new Set<string>();
  for (let i = window.length - 1; i >= 0; i--) {
    const commit = window[i];
    for (const change of commit.changes) {
      if (!isDocPath(change.path)) continue;
      const id = feedPieceIdFromPath(change.path);
      if (seenSeqDoc.has(`${commit.sha}|${id}`)) continue;

      const commitActor = commit.actor ?? "unknown";
      // Every work/teams change is parsed: a newly Communicated close is
      // workshop-wide, independent of ownership, touch history, and watches.
      const state = docStateAt(store, commit, change.path, change.status);
      // Parent state (parsed for M events — reused by the type derivation):
      // isRelevant needs it for DEPARTURE matching (piece left a watched team).
      const parentFm =
        state && change.status === "M"
          ? parseFm(store.showFile(`${commit.sha}^`, change.path))
          : null;
      const communicatedClose = isNewCommunicatedClose(
        parentFm?.fm ?? null,
        state?.fm ?? null,
        change.status,
      );
      if (
        !communicatedClose &&
        !isRelevant(
          state ? { fm: state.fm, summary: state.summary } : null,
          change.path,
          id,
          ctx,
          commitActor,
          parentFm,
        )
      ) {
        continue;
      }

      let type: FeedEventType;
      let changedFields: string[] = [];
      let unparseable: boolean | undefined;
      let closeReason: string | null | undefined;
      if (change.status === "D") {
        // Tombstone; `state` (parent blob) may be null — emit regardless (A4).
        type = "deleted";
        closeReason = state?.fm.close_reason ?? undefined;
      } else if (!state) {
        // Unparseable content at event time: the mutation still surfaces
        // (awareness never trails a bricking patch), but team/summary and
        // field diffs are unavailable.
        type = change.status === "A" ? "create" : "patch";
        unparseable = true;
      } else if (change.status === "A") {
        // A re-added doc whose original create event predates this commit
        // is a RESTORE (out-of-band deletion later healed), not a create.
        // Merge commits (proposal promotions) are excluded: their create
        // events legitimately predate the merge.
        const firstCreate = state.fm.events.find((e) => e.type === "create");
        const createAgeMs = firstCreate
          ? Date.parse(commit.at) - Date.parse(firstCreate.at)
          : 0;
        if (
          commit.parents === 1 &&
          firstCreate &&
          Number.isFinite(createAgeMs) &&
          createAgeMs > 120_000
        ) {
          type = "restored";
          closeReason = state.fm.close_reason;
        } else {
          type = "create";
        }
      } else {
        const added = newestAddedEventType(parentFm?.fm ?? null, state.fm);
        if (parentFm?.fm.owner && parentFm.fm.owner !== state.fm.owner) {
          // Ownership transfer — the handover label (I1): the status story
          // shows who took over without archaeology. Owner-diff wins over
          // the events[] tail label (a patch that transfers IS a handover).
          // Unowned -> owned is a plain claim (nothing was handed over).
          type = "handover";
        } else if (added) {
          type = added;
        } else {
          type = "patch";
        }
        changedFields = diffChangedFields(
          parentFm?.fm ?? null,
          state.fm,
          parentFm?.body ?? null,
          state.body,
        );
      }

      events.push({
        seq: commit.sha,
        at: commit.at,
        by: commit.actor ?? "unknown",
        type,
        piece: id,
        path: change.path,
        team: state?.fm.team ?? null,
        tip: commit.sha,
        changed_fields: changedFields,
        summary: state?.summary ?? "",
        scope: state?.fm.scope ?? null,
        ...(closeReason !== undefined ? { close_reason: closeReason } : {}),
        ...(unparseable ? { unparseable } : {}),
        attested: commitHasFilesignTrailer(commit.message),
      });
      seenSeqDoc.add(`${commit.sha}|${id}`);
      if (events.length >= limit) return events;
    }
  }
  return events;
}

/** Query-time due-date crossings for in-scope docs (A11) — never stored. */
function duePassedEvents(
  docs: AtelierPiece[],
  store: RepoStore,
  actor: string,
  watches: FeedWatches,
  tip: string,
  limit: number,
  scope: FeedScope,
  sinceDate?: string,
): FeedEvent[] {
  const today = new Date().toISOString().slice(0, 10);
  const now = new Date().toISOString();
  const out: FeedEvent[] = [];
  // Same scope semantics as the main path (S4): mine = owned + touched +
  // watched. An unowned overdue piece the actor created (touched) DOES
  // belong to their mine feed.
  const touched =
    scope === "mine"
      ? new Set(store.pathsTouchedByActor(actor))
      : new Set<string>();
  const owned = new Set(
    docs
      .filter((d) => d.frontmatter.owner === actor)
      .map((d) => d.frontmatter.id),
  );
  for (const d of docs) {
    const fm = d.frontmatter;
    if (fm.kind !== "work" || fm.status !== "Open") continue;
    if (!fm.due_date || fm.due_date >= today) continue;
    if (fm.due_date && !/^\d{4}-\d{2}-\d{2}$/.test(fm.due_date)) continue;
    // S4 transition semantics: one event per CROSSING — a due date that was
    // already past at the reader's cursor was covered by an earlier read.
    const bornInWindow =
      sinceDate !== undefined &&
      (fm.events.find((e) => e.type === "create")?.at ?? "") > sinceDate;
    if (sinceDate && fm.due_date <= sinceDate && !bornInWindow) continue;
    if (watches.mutes.includes(fm.id)) continue;
    const watched =
      watches.pieces.includes(fm.id) ||
      watches.teams.includes(fm.team) ||
      watches.prefixes.some((p) => d.body.summary.startsWith(p));
    const inMine =
      owned.has(fm.id) || touched.has(d.path) || fm.owner === actor;
    if (scope === "watched" ? !watched : !inMine && !watched) {
      continue;
    }
    out.push({
      seq: `due:${fm.id}`,
      at: now,
      by: "atelier",
      type: "due_passed",
      piece: fm.id,
      path: d.path,
      team: fm.team || null,
      tip,
      changed_fields: [],
      summary: d.body.summary,
      scope: fm.scope ?? null,
      derived: true,
      attested: false,
    });
    if (out.length >= limit) break;
  }
  return out;
}

export type FeedQuery = {
  // re-exported for feed/wait.ts (the shared wait loop consumer)
  sinceSha?: string;
  scope: FeedScope;
  limit: number;
};

/**
 * Full pull-feed projection for one actor. Stateless: nothing advances
 * server-side; pass the returned `next` back as `since` to resume.
 */
export function projectFeed(
  store: RepoStore,
  docs: AtelierPiece[],
  actor: string,
  watches: FeedWatches,
  query: FeedQuery,
): FeedProjection {
  const tip = store.tipSha();

  if (query.sinceSha && !store.isAncestorOfTip(query.sinceSha)) {
    // Cursor predates retained history (or is invalid, e.g. a derived
    // seq): hand the agent the rewind contract instead of silently
    // skipping events (A5). next = oldest_available so a client that
    // resumes from `next` terminates — never echo the invalid cursor.
    const oldest = store.oldestSha();
    return {
      events: [],
      next: oldest,
      rewind: { oldest_available: oldest },
    };
  }

  // N8 — bootstrap costs ONE call: a since-less read returns the NEWEST
  // `limit` RELEVANT events (not the genesis walk, not newest-N commits
  // pre-filter). Walk the full window newest-first (reversed window makes
  // eventsFromWindow collect from the newest end), then restore the
  // oldest→newest output contract.
  if (!query.sinceSha) {
    const log = store.logCommits({ maxCommits: MAX_WALK_COMMITS });
    const collected = eventsFromWindow(
      store,
      [...log].reverse(),
      docs,
      actor,
      watches,
      query.scope,
      query.limit,
    ).reverse();
    const tailDue =
      query.scope !== "all"
        ? duePassedEvents(
            docs,
            store,
            actor,
            watches,
            tip,
            query.limit - collected.length,
            query.scope,
          )
        : [];
    return {
      events: [...collected, ...tailDue],
      next: tip,
      rewind: null,
    };
  }

  const log = store.logCommits({ maxCommits: MAX_WALK_COMMITS });
  const window: CommitLogEntry[] = [];
  let sinceDate: string | undefined;
  for (const c of log) {
    if (query.sinceSha && c.sha === query.sinceSha) {
      // The cursor's own commit date bounds due_passed crossings (S4):
      // a due date already passed at the cursor was covered by earlier reads.
      sinceDate = c.at.slice(0, 10);
      break;
    }
    window.push(c);
  }

  const events = eventsFromWindow(
    store,
    window,
    docs,
    actor,
    watches,
    query.scope,
    query.limit,
  );

  if (query.scope !== "all") {
    events.push(
      ...duePassedEvents(
        docs,
        store,
        actor,
        watches,
        tip,
        query.limit - events.length,
        query.scope,
        sinceDate,
      ),
    );
  }

  // Resume cursor = last REAL event's commit sha; derived events (due:<id>)
  // are never valid cursors.
  const lastReal = [...events].reverse().find((e) => !e.derived);
  const next = lastReal ? lastReal.seq : query.sinceSha ? query.sinceSha : tip;

  return { events, next, rewind: null };
}

type FeedHealth = {
  healthy: boolean;
  tip: string;
  walk_commits: number;
  walk_cap: number;
  doc_changes: number;
  events_projected: number;
  /** Set when unhealthy — the starvation signature or the dropped-event count. */
  detail?: string;
};

/**
 * Feed self-observation (operator ask, fruit-femur-flag): the feed has
 * silently regressed to zero events more than once (1.6.0 tail bug, 2.7.0
 * projection starvation). Health asserts the projection sees every doc
 * change the walked history holds: for the walked window, work/teams doc
 * changes == projected real events (exactly one event per (commit, doc)
 * change by construction — scope "all", no relevance filtering). A canary
 * walk (max-count 1, tiny output) distinguishes "empty history" from
 * "walk broken": a walk killed by output-size caps returns [] on every
 * window size, so canary>0 && walk==0 is the starvation signature.
 * The walk is BOUNDED to a recent window (FEED_HEALTH_WALK_CAP): a health
 * probe must never block the event loop for minutes on a 4k-commit walk
 * (2.8.0 deploy finding — full-depth equality is CI's job on fixtures).
 * Shared by the HTTP route and the MCP feed_health tool.
 */
export const FEED_HEALTH_WALK_CAP = 100;

export function feedHealth(
  store: RepoStore,
  docs: AtelierPiece[],
  actor: string,
  walkCap = FEED_HEALTH_WALK_CAP,
): FeedHealth {
  const tip = store.tipSha();
  const canary = store.logCommits({ maxCommits: 1 });
  const log = store.logCommits({ maxCommits: walkCap });
  const docChanges = log.reduce(
    (n, c) => n + c.changes.filter((ch) => isDocPath(ch.path)).length,
    0,
  );
  const unfiltered: FeedWatches = {
    pieces: [],
    teams: [],
    prefixes: [],
    actors: [],
    mutes: [],
    push: {},
  };
  const events = eventsFromWindow(
    store,
    [...log].reverse(),
    docs,
    actor,
    unfiltered,
    "all",
    Math.max(docChanges, 1),
  );
  const walkBroken = canary.length > 0 && log.length === 0;
  const projectionComplete = docChanges === events.length;
  const healthy = !walkBroken && projectionComplete;
  let detail: string | undefined;
  if (walkBroken) {
    detail =
      "walk returned no commits while history is non-empty — projection starved (output-size cap or git failure)";
  } else if (!projectionComplete) {
    detail = `projection dropped events in the walked window: ${docChanges} doc changes, ${events.length} events projected`;
  }
  return {
    healthy,
    tip,
    walk_commits: log.length,
    walk_cap: walkCap,
    doc_changes: docChanges,
    events_projected: events.length,
    ...(detail !== undefined ? { detail } : {}),
  };
}

/**
 * Enrich a piece's commit history (newest-first HistoryEntry[]) with the
 * same event derivation the feed uses — type + changed_fields per commit —
 * so timeline UIs don't parse commit messages. Status is derived from blob
 * presence (parent blob missing + blob present = A; blob missing = D).
 */
export function pieceCommitHistory(
  store: RepoStore,
  path: string,
  entries: HistoryEntry[],
): (HistoryEntry & {
  type: FeedEventType;
  changed_fields: string[];
  close_reason?: string | null;
  /** Same derivation as feed events: the commit carries a Filesign trailer. */
  attested: boolean;
})[] {
  return entries.map((e) => {
    const raw = store.showFile(e.sha, path);
    const parentRaw = store.showFile(`${e.sha}^`, path);
    const state = parseFm(raw);
    const parent = parseFm(parentRaw);

    let type: FeedEventType;
    if (!state && parent) {
      type = "deleted";
    } else if (!parent && state) {
      type = "create";
    } else if (!state) {
      type = "patch";
    } else {
      const added = newestAddedEventType(parent?.fm ?? null, state.fm);
      if (parent?.fm.owner && parent.fm.owner !== state.fm.owner) {
        // I1: ownership transfer carries the handover label (owner-diff
        // wins over the events[] tail label). Unowned -> owned = claim.
        type = "handover";
      } else if (added) {
        type = added;
      } else {
        type = "patch";
      }
    }

    const changed_fields =
      state && parent
        ? diffChangedFields(parent.fm, state.fm, parent.body, state.body)
        : [];

    return {
      ...e,
      type,
      changed_fields,
      ...(state ? { close_reason: state.fm.close_reason } : {}),
      attested: e.attested,
    };
  });
}
