import type { AtelierDocument, EventType, Frontmatter } from "../types.js";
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
  if (!FIREABLE.has(type)) {
    throw new GateError(
      "invalid_event",
      `unknown event type "${type}"; allowed: ${FIREABLE_EVENT_TYPES.join("|")}`,
      400,
    );
  }
}

const DUE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function assertDueDateFormat(due: string | null): void {
  if (due === null) return;
  if (!DUE_RE.test(due)) {
    throw new GateError(
      "invalid_due_date",
      "due_date must be YYYY-MM-DD or empty",
    );
  }
}

/** Open + owned ⇒ due_date required (anti-zombie). */
export function assertAntiZombie(fm: Frontmatter): void {
  if (fm.status === "Open" && fm.owner && !fm.due_date) {
    throw new GateError(
      "due_date_required_when_owned",
      "Open documents with an owner must have due_date set",
    );
  }
  if (fm.status === "Closed" && !fm.close_reason) {
    throw new GateError(
      "invalid_document",
      "Closed documents require close_reason",
    );
  }
  if (fm.status === "Open" && fm.close_reason) {
    throw new GateError(
      "invalid_document",
      "Open documents must not have close_reason",
    );
  }
  assertDueDateFormat(fm.due_date);
}

export function assertWorkRequiredFields(fm: Frontmatter): void {
  if (fm.kind !== "work") return;
  if (!fm.user) throw new GateError("invalid_document", "user is required");
  if (!fm.team) throw new GateError("invalid_document", "team is required");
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
  | "event_unsatisfactory";

export type CanActOptions = {
  /** When claim_self and owner is a team id, true if actor is on that team's member list. */
  teamMember?: boolean;
};

/**
 * Owner-gated edits with carve-outs:
 * - empty owner: only claim_self
 * - owner is a team id + teamMember: claim_self (member takes ownership)
 * - owner == actor: edit / owner events
 * - unsatisfactory: owner or user
 */
export function assertCanAct(
  actor: string,
  doc: AtelierDocument,
  action: AuthzAction,
  opts: CanActOptions = {},
): void {
  const { owner, user } = doc.frontmatter;

  if (action === "claim_self") {
    if (!owner) return;
    if (opts.teamMember) return;
    throw new GateError("not_owner", "document already has an owner", 403);
  }

  if (action === "event_unsatisfactory") {
    if (actor === owner || actor === user) return;
    throw new GateError(
      "not_owner",
      "only owner or user may fire unsatisfactory",
      403,
    );
  }

  if (!owner) {
    throw new GateError(
      "not_owner",
      "unowned documents may only be claimed (set owner to self)",
      403,
    );
  }
  if (actor !== owner) {
    throw new GateError(
      "not_owner",
      "only the owner may modify this document",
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
