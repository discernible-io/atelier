export type Status = "Open" | "Closed";
export type CloseReason =
  | "Completed"
  | "Authoritative"
  | "Abandoned"
  | "Duplicated";
export type DocKind = "work" | "team" | "workflow";
export type EventType =
  | "create"
  | "complete"
  | "abandon"
  | "duplicate"
  | "communicate"
  | "unsatisfactory";

export type AtelierEvent = {
  at: string;
  by: string;
  type: EventType;
  duplicate_of?: string;
};

export type Frontmatter = {
  id: string;
  kind: DocKind;
  status: Status;
  close_reason: CloseReason | null;
  /**
   * Immutable subject/creator identity (session actor at create).
   * Allowlisted rodit_id or API-key actor name; not a nickname.
   */
  rodit_id: string;
  /** Allowlisted ACL principal; transferable. Often equals rodit_id at create. */
  owner: string;
  /** Freeform nickname; not validated against ATELIER_USERS. */
  user: string;
  team: string;
  due_date: string | null;
  /** Actor id attestation; persists across owner transfer until voluntarily changed. */
  approved_by: string | null;
  inspired_by: string | null;
  duplicate_of: string | null;
  events: AtelierEvent[];
};

export type DocumentBody = {
  summary: string;
  successCriteria: string;
  notes: string;
  links: string;
};

export type AtelierDocument = {
  path: string;
  frontmatter: Frontmatter;
  body: DocumentBody;
  raw: string;
};

export type GateErrorCode =
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "not_owner"
  | "invalid_document"
  | "invalid_event"
  | "due_date_required_when_owned"
  | "cas_conflict"
  | "cas_required"
  | "duplicate_of_required"
  | "invalid_due_date"
  | "unknown_actor"
  | "unknown_team"
  | "workflow_drift"
  | "idempotency_conflict"
  | "invalid_signature";

export class GateError extends Error {
  constructor(
    readonly code: GateErrorCode,
    message: string,
    readonly status = 400,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "GateError";
  }
}
