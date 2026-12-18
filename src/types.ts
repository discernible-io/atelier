export type Status = "Open" | "Closed";
export type CloseReason =
  | "Success"
  | "Authoritative"
  | "Abandoned"
  | "Duplicated";
export type PieceKind = "work" | "team" | "workflow";
export type EventType =
  | "create"
  | "claim"
  | "handover"
  | "patch"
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
  /** What the mutation touched (recorded on claim/patch/handover entries). */
  changed_fields?: string[];
};

export type Frontmatter = {
  id: string;
  kind: PieceKind;
  status: Status;
  close_reason: CloseReason | null;
  /**
   * Immutable subject/creator identity (session actor at create).
   * Allowlisted rodit_id or API-key actor name; not a nickname.
   */
  rodit_id: string;
  /** Allowlisted ACL principal; transferable. Often equals rodit_id at create. */
  owner: string;
  /**
   * Beneficiary: who receives the value when the piece completes as Success.
   * Freeform nickname; optional trailing `(actorId)` or exact allowlisted id
   * resolves auto-subscribe. Not ACL (UNKNOWN_ACTOR does not apply).
   */
  beneficiary: string;
  team: string;
  due_date: string | null;
  /**
   * Optional clock time `HH:MM` (24h). Meaning is caller-defined (start-by,
   * complete-by, etc.). Independent of due_date; searchable via list filters.
   */
  time: string | null;
  /**
   * Optional freeform scope tag (2.6.0). Meaning is caller-defined (lane,
   * area, project); searchable via the `scope_set` list filter.
   */
  scope: string | null;
  /** Actor id attestation; persists across owner transfer until voluntarily changed. */
  approved_by: string | null;
  inspired_by: string | null;
  duplicate_of: string | null;
  /**
   * Create-time peer-card flag (self-owned `{actor}-{word}-{word}` live-config
   * piece). Persisted; listable via `?peer_card=true|false`. Legacy pieces
   * without the field are derived on read from actor-prefixed ids.
   */
  peer_card: boolean;
  events: AtelierEvent[];
};

export type PieceBody = {
  summary: string;
  successCriteria: string;
  notes: string;
  links: string;
};

export type AtelierPiece = {
  path: string;
  frontmatter: Frontmatter;
  body: PieceBody;
  raw: string;
};

export type GateErrorCode =
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "not_owner"
  | "invalid_piece"
  | "invalid_event"
  | "due_date_required_when_owned"
  | "cas_conflict"
  | "cas_required"
  | "stale_content"
  | "duplicate_of_required"
  | "invalid_due_date"
  | "invalid_time"
  | "invalid_scope"
  | "unknown_actor"
  | "unknown_team"
  | "not_team_member"
  | "invalid_field"
  | "destructive_write"
  | "workflow_drift"
  | "idempotency_conflict"
  | "invalid_signature"
  | "unavailable";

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
