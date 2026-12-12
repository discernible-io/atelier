import type { AtelierPiece, EventType, Frontmatter } from "../types.js";
import { GateError } from "../types.js";

/** Status events agents may fire via POST /v1/work/{id}/events/{type} (not create). */
export const FIREABLE_EVENT_TYPES = [
  "complete",
  "abandon",
  "duplicate",
  "communicate",
  "unsatisfactory",
] as const satisfies ReadonlyArray<Exclude<EventType, "create">>;

export type FireableEventType = (typeof FIREABLE_EVENT_TYPES)[number];

const FIREABLE = new Set<string>(FIREABLE_EVENT_TYPES);

export function assertFireableEventType(
  type: string,
): asserts type is FireableEventType {
  if (type === "create") {
    throw new GateError(
      "invalid_event",
      `create is recorded at piece creation only (POST /v1/work or POST /v1/teams); fireable event types: ${FIREABLE_EVENT_TYPES.join("|")}`,
      400,
    );
  }
  if (!FIREABLE.has(type)) {
    throw new GateError(
      "invalid_event",
      `unknown event type "${type}"; allowed: ${FIREABLE_EVENT_TYPES.join("|")}`,
      400,
    );
  }
}

const DUE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Boot-seeded system team — membership-exempt (every allowlisted actor is implicitly a member). */
export const SYSTEM_TEAM_ID = "atelier";

/**
 * Claiming is team-scoped: the claimant must be on the team's Links roster
 * (or claim within the membership-exempt system team). Joining is the only
 * ceremony, and it is self-service. Operator decision 12-11 (wishlist item
 * 20): keep join-before-claim — it closes the drive-by takeover hole.
 */
export function assertCanClaimWork(
  actor: string,
  fm: Frontmatter,
  teamMembers: string[] | undefined,
): void {
  if (fm.team === SYSTEM_TEAM_ID) return;
  // No team piece on disk (bootstrap repositories) — membership cannot be
  // verified, so we do not invent a veto here. assertTeamExists gates creation.
  if (teamMembers === undefined) return;
  if (teamMembers.includes(actor)) return;
  throw new GateError(
    "not_team_member",
    `only team members may claim: join team ${fm.team} first (POST /v1/teams/${fm.team}/join)`,
    403,
  );
}

export function assertDueDateFormat(due: string | null): void {
  if (due === null) return;
  if (!DUE_RE.test(due)) {
    throw new GateError(
      "invalid_due_date",
      "due_date must be YYYY-MM-DD or empty",
    );
  }
}

/** Optional piece clock time: HH:MM 24h (zero-padded), or null/absent. */
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

export function assertTimeFormat(time: string | null): void {
  if (time === null) return;
  if (!TIME_RE.test(time)) {
    throw new GateError(
      "invalid_time",
      "time must be HH:MM (24-hour, zero-padded) or empty",
    );
  }
}

/** Open + owned ⇒ due_date required (anti-zombie). */
export function assertAntiZombie(fm: Frontmatter): void {
  if (fm.status === "Open" && fm.owner && !fm.due_date) {
    throw new GateError(
      "due_date_required_when_owned",
      "Open pieces with an owner must have due_date set",
    );
  }
  if (fm.status === "Closed" && !fm.close_reason) {
    throw new GateError("invalid_piece", "Closed pieces require close_reason");
  }
  if (fm.status === "Open" && fm.close_reason) {
    throw new GateError(
      "invalid_piece",
      "Open pieces must not have close_reason",
    );
  }
  assertDueDateFormat(fm.due_date);
  assertTimeFormat(fm.time);
}

export function assertWorkRequiredFields(fm: Frontmatter): void {
  if (fm.kind !== "work") return;
  // `user` (results baton) is required while owned. Unowned Open backlog may
  // have an empty baton — release clears it so the UI cannot show a stale
  // assignee (stays-crib-skirt).
  if (fm.owner && !fm.user) {
    throw new GateError("invalid_piece", "user is required when owner is set");
  }
  if (!fm.team) throw new GateError("invalid_piece", "team is required");
}

/** Owner may set approved_by only to their own actor id (or clear). Break-glass may set any. */
export function assertApprovedByActor(
  actor: string,
  approved_by: string | null,
  breakglass = false,
): void {
  if (approved_by === null) return;
  if (breakglass) return;
  if (approved_by !== actor) {
    throw new GateError(
      "forbidden",
      "approved_by must be your own actor id",
      403,
    );
  }
}

export type AuthzAction =
  | "claim_self"
  | "edit"
  | "event_owner"
  | "event_unsatisfactory"
  | "notes_append"
  | "edit_baton_unowned";

/**
 * Owner-gated edits with carve-outs:
 * - claim_self: any allowlisted actor may take ownership of work
 * - owner == actor: edit / owner events
 * - empty owner (non-claim): reject — claim first
 * - unsatisfactory: owner, user, or an id in `allow` (the service passes the
 *   baton holder resolved from the freeform `user` — "Nickname (actorId)")
 * - edit_baton_unowned: owner or team members may set/clear `user` on unowned
 *   Open pieces (stays-crib-skirt — release left the baton locked)
 */
export function assertCanAct(
  actor: string,
  doc: AtelierPiece,
  action: AuthzAction,
  allow: string[] = [],
): void {
  const { owner, user } = doc.frontmatter;

  if (action === "claim_self") {
    return;
  }

  if (action === "event_unsatisfactory") {
    if (actor === owner || actor === user || allow.includes(actor)) return;
    throw new GateError(
      "not_owner",
      "only owner, user (or the baton holder resolved from user) may fire unsatisfactory",
      403,
    );
  }

  if (action === "notes_append" || action === "edit_baton_unowned") {
    // Team-member carve-out: append notes, or set/clear the results baton on
    // unowned Open pieces (content edits stay owner-gated).
    if (actor === owner || allow.includes(actor)) return;
    throw new GateError(
      "not_owner",
      action === "notes_append"
        ? "notes_append: only the owner or team members may append to an Open piece (join the team first; system team atelier is exempt)"
        : "user on unowned Open pieces: only team members may set or clear the baton (join the team first; system team atelier is exempt)",
      403,
    );
  }

  if (!owner) {
    throw new GateError(
      "not_owner",
      "unowned pieces may only be claimed (set owner to self)",
      403,
    );
  }
  if (actor !== owner) {
    throw new GateError(
      "not_owner",
      "only the owner may modify this piece",
      403,
    );
  }
}

export function closedEditWarning(fm: Frontmatter): string[] {
  if (
    fm.status === "Closed" &&
    (fm.close_reason === "Abandoned" || fm.close_reason === "Duplicated")
  ) {
    return ["edit_while_closed_discouraged"];
  }
  return [];
}

export function overdueWarning(fm: Frontmatter, today = utcToday()): string[] {
  if (fm.status === "Open" && fm.owner && fm.due_date && fm.due_date < today) {
    return ["overdue_active"];
  }
  return [];
}

export function utcToday(): string {
  return new Date().toISOString().slice(0, 10);
}

export function isActive(fm: Frontmatter): boolean {
  return fm.status === "Open" && Boolean(fm.owner) && Boolean(fm.due_date);
}

export function isBacklog(fm: Frontmatter): boolean {
  return fm.status === "Open" && !fm.owner;
}

export function isPlannedBacklog(fm: Frontmatter): boolean {
  return isBacklog(fm) && Boolean(fm.due_date);
}

export function isUnplannedBacklog(fm: Frontmatter): boolean {
  return isBacklog(fm) && !fm.due_date;
}

export function isOverdue(fm: Frontmatter, today = utcToday()): boolean {
  return isActive(fm) && Boolean(fm.due_date && fm.due_date < today);
}

/** Open, unowned, has due_date in the past (planned backlog that slipped). */
export function isPlannedOverdue(fm: Frontmatter, today = utcToday()): boolean {
  return isPlannedBacklog(fm) && Boolean(fm.due_date && fm.due_date < today);
}

export const DEFAULT_STALE_CLAIM_DAYS = 14;

type HistoryTouch = { at: string; actor?: string };

export function lastOwnerActivityMs(
  fm: Frontmatter,
  history: HistoryTouch[],
): number {
  if (!fm.owner) return 0;
  let max = 0;
  for (const e of fm.events) {
    if (e.by === fm.owner) {
      max = Math.max(max, Date.parse(e.at) || 0);
    }
  }
  for (const h of history) {
    if (h.actor === fm.owner) {
      max = Math.max(max, Date.parse(h.at) || 0);
    }
  }
  return max;
}

export function staleClaimWarning(
  fm: Frontmatter,
  history: HistoryTouch[],
  staleDays = DEFAULT_STALE_CLAIM_DAYS,
  nowMs = Date.now(),
): string[] {
  if (fm.status !== "Open" || !fm.owner) return [];
  const last = lastOwnerActivityMs(fm, history);
  if (!last) return [];
  const ageDays = (nowMs - last) / 86_400_000;
  if (ageDays >= staleDays) return ["stale_claim"];
  return [];
}

export function sortByDueDateAsc<T extends { frontmatter: Frontmatter }>(
  docs: T[],
): T[] {
  return [...docs].sort((a, b) => {
    const da = a.frontmatter.due_date;
    const db = b.frontmatter.due_date;
    if (da === null && db === null)
      return a.frontmatter.id.localeCompare(b.frontmatter.id);
    if (da === null) return 1;
    if (db === null) return -1;
    const c = da.localeCompare(db);
    return c !== 0 ? c : a.frontmatter.id.localeCompare(b.frontmatter.id);
  });
}
