import { isActorPrefixedId } from "../ids/words.js";
import type { AtelierPiece, EventType, Frontmatter } from "../types.js";
import { GateError } from "../types.js";

/** Status events agents may fire via POST /v1/work/{id}/events/{type} (not create). */
export const FIREABLE_EVENT_TYPES = [
  "success",
  "abandon",
  "duplicate",
  "communicate",
  "unsatisfactory",
] as const satisfies ReadonlyArray<Exclude<EventType, "create">>;

export type FireableEventType = (typeof FIREABLE_EVENT_TYPES)[number];

const FIREABLE = new Set<string>(FIREABLE_EVENT_TYPES);

/** Legacy pre-5.0.0 event name; accepted on write and normalized to success. */
export function canonicalFireableEventType(type: string): string {
  return type === "complete" ? "success" : type;
}

export function assertFireableEventType(
  type: string,
): asserts type is FireableEventType {
  const canonical = canonicalFireableEventType(type);
  if (canonical === "create") {
    throw new GateError(
      "invalid_event",
      `create is recorded at piece creation only (POST /v1/work or POST /v1/teams); fireable event types: ${FIREABLE_EVENT_TYPES.join("|")}`,
      400,
    );
  }
  if (!FIREABLE.has(canonical)) {
    throw new GateError(
      "invalid_event",
      `unknown event type "${type}"; allowed: ${FIREABLE_EVENT_TYPES.join("|")}`,
      400,
    );
  }
}

const DUE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Evergreen due_date for Closed/Communicated normative pieces (WORKFLOW
 * and work sealed via communicate) and for owned Open teams. Meaning: next
 * review horizon; not an open-work deadline.
 */
export const AUTHORITATIVE_DUE_DATE = "2099-12-31";
export const EVERGREEN_DUE_DATE = AUTHORITATIVE_DUE_DATE;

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

function assertDueDateFormat(due: string | null): void {
  if (due === null) return;
  if (!DUE_RE.test(due)) {
    throw new GateError(
      "invalid_due_date",
      "due_date must be YYYY-MM-DD or empty",
    );
  }
}

/**
 * Ruling 4 (operator, 2026-12-18): past dates are banned on writes that SET
 * a due date — create, claim, and patch-when-changing. Claiming is
 * forward-looking; a past date cannot be expressed intentionally. Existing
 * historical values stay readable and round-trip untouched (legacy 1970
 * [Doc] pieces are immutable history — a whole-field PATCH echoing them
 * must not fail). 2099-12-31 is the long-lived convention. `time` is
 * HH:MM without a date component and stays format-validated only.
 */
export function assertDueDateNotPast(due: string | null | undefined): void {
  if (!due) return;
  if (!DUE_RE.test(due)) return; // format errors handled by assertDueDateFormat
  const today = new Date().toISOString().slice(0, 10);
  if (due < today) {
    throw new GateError(
      "invalid_due_date",
      `due_date ${due} is in the past — due dates may not be set in the past on create/claim (use ${today} or later; 2099-12-31 for long-lived reference pieces)`,
    );
  }
}

/** Optional piece clock time: HH:MM 24h (zero-padded), or null/absent. */
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

function assertTimeFormat(time: string | null): void {
  if (time === null) return;
  if (!TIME_RE.test(time)) {
    throw new GateError(
      "invalid_time",
      "time must be HH:MM (24-hour, zero-padded) or empty",
    );
  }
}

/**
 * Open + owned ⇒ due_date required (anti-zombie).
 * Closed/Communicated ⇒ due_date required (WORKFLOW and sealed work).
 */
export function assertAntiZombie(fm: Frontmatter): void {
  if (fm.status === "Open" && fm.owner && !fm.due_date) {
    throw new GateError(
      "due_date_required_when_owned",
      "Open pieces with an owner must have due_date set",
    );
  }
  if (
    fm.status === "Closed" &&
    fm.close_reason === "Communicated" &&
    !fm.due_date
  ) {
    throw new GateError(
      "due_date_required_when_owned",
      "Closed/Communicated pieces must have due_date set (WORKFLOW and sealed work)",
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
  assertScopeFormat(fm.scope);
}

/** Optional freeform scope tag: a string (bounded), or null/absent. */
const SCOPE_MAX = 200;

function assertScopeFormat(scope: string | null | undefined): void {
  if (scope === null || scope === undefined) return;
  if (typeof scope !== "string" || scope.length > SCOPE_MAX) {
    throw new GateError(
      "invalid_scope",
      `scope must be a string of at most ${SCOPE_MAX} chars, or empty`,
    );
  }
}

export function assertWorkRequiredFields(fm: Frontmatter): void {
  if (fm.kind !== "work") return;
  // Beneficiary is required while owned. Unowned Open may be empty: release
  // clears only a beneficiary that names the former owner; third-party stays.
  if (fm.owner && !fm.beneficiary) {
    throw new GateError(
      "invalid_piece",
      "beneficiary is required when owner is set",
    );
  }
  if (!fm.team) throw new GateError("invalid_piece", "team is required");
}

/** Owner may set approved_by only to their own actor id (or clear). */
export function assertApprovedByActor(
  actor: string,
  approved_by: string | null,
): void {
  if (approved_by === null) return;
  if (approved_by !== actor) {
    throw new GateError(
      "forbidden",
      "approved_by must be your own actor id",
      403,
    );
  }
}

type AuthzAction =
  | "claim_self"
  | "edit"
  | "event_owner"
  | "event_unsatisfactory"
  | "event_team_reseal"
  | "edit_team_content"
  | "edit_beneficiary_unowned";

/**
 * Owner-gated edits with carve-outs:
 * - claim_self: any allowlisted actor may take ownership of work
 * - owner == actor: edit / owner events
 * - empty owner (non-claim): reject — claim first
 * - unsatisfactory: owner, beneficiary, or an id in `allow` (resolved from
 *   freeform beneficiary — "Nickname (actorId)")
 * - edit_beneficiary_unowned: team members may set/clear `beneficiary` on
 *   unowned Open pieces (stays-crib-skirt)
 */
export function assertCanAct(
  actor: string,
  doc: AtelierPiece,
  action: AuthzAction,
  allow: string[] = [],
  membershipExempt = false,
): void {
  const { owner, beneficiary } = doc.frontmatter;

  if (action === "claim_self") {
    return;
  }

  if (action === "event_unsatisfactory") {
    // 4.0.1 (fruit-femur-flag BUG, operator ruling (a)): owning-team members
    // may challenge Closed records — self-serve membership = accepting
    // responsibility (shore-ramp-awoke). membershipExempt = the system team
    // atelier (claim-exempt ⇒ challenge-exempt).
    if (membershipExempt) return;
    if (actor === owner || actor === beneficiary || allow.includes(actor))
      return;
    throw new GateError(
      "not_owner",
      "only the owner, the beneficiary (or the actor resolved from it), or the owning team's members may fire unsatisfactory",
      403,
    );
  }

  if (action === "event_team_reseal" || action === "edit_team_content") {
    // 4.2.0: members who can unseal a team piece may restore it. System team
    // `atelier` stays owner-gated for reseal/content (owner is the gate).
    if (actor === owner || allow.includes(actor)) return;
    throw new GateError(
      "not_owner",
      action === "event_team_reseal"
        ? "only the owner or the team's members may success/communicate a team piece"
        : "only the owner or the team's members may patch team content (summary/notes/links/success_criteria)",
      403,
    );
  }

  if (action === "edit_beneficiary_unowned") {
    // Team-member carve-out: set/clear beneficiary on
    // unowned Open pieces (content edits stay owner-gated).
    if (actor === owner || allow.includes(actor)) return;
    throw new GateError(
      "not_owner",
      "beneficiary on unowned Open pieces: only team members may set or clear it (join the team first; system team atelier is exempt)",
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
    // 4.0.2 (runny-glad-nacho): the Open-piece message teaches the remedy —
    // claim transfers ownership from any current owner. On Closed pieces
    // claim doesn't apply: the message stays terminal (reopen via
    // unsatisfactory).
    const remedy =
      doc.frontmatter.kind === "team"
        ? doc.frontmatter.status === "Open"
          ? "only the owner may modify this team piece — team pieces are not claimed via POST /v1/work/{id}/claim; owning-team members may patch team content and reseal; an operator may POST /v1/ops/repair with action reassign_team_owner"
          : "only the owner may modify this team piece — team pieces are not claimed (the piece is Closed — reopen via unsatisfactory if the challenge is needed)"
        : doc.frontmatter.status === "Open"
          ? "only the owner may modify this piece — claim it first: claim transfers ownership from any current owner (unowned, team-owned, or actor-owned; team members only; the former owner stays subscribed)"
          : "only the owner may modify this piece (the piece is Closed — reopen via unsatisfactory if the challenge is needed)";
    throw new GateError("not_owner", remedy, 403);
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

/** Hand-written `{actor}-…` id with `peer_card: false` (stops Directory false positives). */
export function peerCardIdMismatchWarning(fm: Frontmatter): string[] {
  if (fm.kind !== "work" || fm.peer_card === true) return [];
  if (
    (fm.owner && isActorPrefixedId(fm.id, fm.owner)) ||
    (fm.rodit_id && isActorPrefixedId(fm.id, fm.rodit_id))
  ) {
    return ["actor_prefixed_id_without_peer_card"];
  }
  return [];
}

function utcToday(): string {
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

const DEFAULT_STALE_CLAIM_DAYS = 14;

type HistoryTouch = { at: string; actor?: string };

function lastOwnerActivityMs(fm: Frontmatter, history: HistoryTouch[]): number {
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
