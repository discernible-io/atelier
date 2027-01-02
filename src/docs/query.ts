import type {
  AtelierPiece,
  CloseReason,
  EventType,
  PieceKind,
  Status,
} from "../types.js";
import { GateError } from "../types.js";

export const LIST_SORT_FIELDS = [
  "due_date",
  "time",
  "owner",
  "status",
  "close_reason",
  "team",
  "beneficiary",
  "rodit_id",
  "id",
  "event",
  "kind",
  "approved_by",
] as const;

type ListSortField = (typeof LIST_SORT_FIELDS)[number];

const LIST_INCLUDE_FIELDS = ["notes", "events"] as const;
type ListIncludeField = (typeof LIST_INCLUDE_FIELDS)[number];

export type ListPiecesQuery = {
  kind?: PieceKind;
  /** Exact owner; empty string matches unowned. */
  owner?: string;
  /** true → only owned (owner non-empty); false → only unowned. */
  owner_set?: boolean;
  /** true → only with due_date; false → only without. */
  due_date_set?: boolean;
  /** true → only with time; false → only without. */
  time_set?: boolean;
  /** true → only with scope; false → only without. */
  scope_set?: boolean;
  /** Exact scope tag match (I-1: lists join streams in understanding scope). */
  scope?: string;
  /** true → peer-cards only; false → non-cards only. */
  peer_card?: boolean;
  status?: Status;
  /** Exact close_reason; empty string matches null. */
  close_reason?: string;
  team?: string;
  beneficiary?: string;
  /** Exact immutable rodit_id. */
  rodit_id?: string;
  /** Exact approved_by; empty string matches null. */
  approved_by?: string;
  due_date?: string;
  /** Inclusive: due_date <= due_before (docs with null due_date excluded). */
  due_before?: string;
  /** Inclusive: due_date >= due_after (docs with null due_date excluded). */
  due_after?: string;
  /** Exact time HH:MM. */
  time?: string;
  /** Inclusive: time <= time_before (null time excluded). */
  time_before?: string;
  /** Inclusive: time >= time_after (null time excluded). */
  time_after?: string;
  /** Match the latest frontmatter event type. */
  event?: EventType;
  /**
   * Unified search (2.8.0): case-insensitive substring over Summary + Notes
   * + Success Criteria + scope. Max 200 chars; empty omitted.
   */
  q?: string;
  /**
   * Fat-list escape hatch. Default list rows omit notes + events;
   * pass notes and/or events (comma or repeated) to include them.
   */
  include?: ListIncludeField[];
  sort?: ListSortField;
  order?: "asc" | "desc";
  /** Max rows after filter/sort (1..500). Absent = return all. */
  limit?: number;
  /** Skip this many filtered rows before limit (default 0). */
  offset?: number;
};

export type ListPiecesPage = {
  pieces: AtelierPiece[];
  total: number;
  truncated: boolean;
  /** Next offset when truncated; omit when the page is complete. */
  next?: number;
};

const KINDS = new Set<PieceKind>(["work", "team", "workflow"]);
const STATUSES = new Set<Status>(["Open", "Closed"]);
const CLOSE_REASONS = new Set<string>([
  "Succeeded",
  "Communicated",
  "Abandoned",
  "Duplicated",
  "Success",
  "Completed",
  "Authoritative",
]);
const EVENTS = new Set<string>([
  "create",
  "claim",
  "handover",
  "patch",
  "success",
  "complete",
  "abandon",
  "duplicate",
  "communicate",
  "unsatisfactory",
]);
const SORTS = new Set<string>(LIST_SORT_FIELDS);

function firstString(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (Array.isArray(value) && typeof value[0] === "string") return value[0];
  return undefined;
}

const INCLUDE_FIELDS = new Set<string>(LIST_INCLUDE_FIELDS);
const Q_MAX_LEN = 200;

/** Allowed GET /v1/pieces query keys (unknown → INVALID_FIELD). */
export const LIST_QUERY_KEYS = new Set<string>([
  "kind",
  "owner",
  "owner_set",
  "due_date_set",
  "time_set",
  "scope_set",
  "scope",
  "peer_card",
  "status",
  "close_reason",
  "team",
  "beneficiary",
  "rodit_id",
  "approved_by",
  "due_date",
  "due_before",
  "due_after",
  "time",
  "time_before",
  "time_after",
  "event",
  "q",
  "include",
  "sort",
  "order",
  "limit",
  "offset",
]);

/** Parse HTTP/MCP list query. Unknown keys → INVALID_FIELD; invalid enums throw. */
export function parseListPiecesQuery(
  raw: Record<string, unknown>,
): ListPiecesQuery {
  const unknown = Object.keys(raw).filter((k) => !LIST_QUERY_KEYS.has(k));
  if (unknown.length) {
    throw new GateError(
      "invalid_field",
      `unknown list query field(s): ${unknown.join(", ")} — allowed: ${[...LIST_QUERY_KEYS].join(", ")}`,
      400,
    );
  }

  const q: ListPiecesQuery = {};

  const kind = firstString(raw.kind);
  if (kind !== undefined) {
    if (!KINDS.has(kind as PieceKind)) {
      throw new GateError(
        "invalid_piece",
        `kind must be work|team|workflow (got ${JSON.stringify(kind)})`,
      );
    }
    q.kind = kind as PieceKind;
  }

  if ("owner" in raw) {
    const owner = firstString(raw.owner);
    if (owner !== undefined) q.owner = owner;
  }

  const ownerSet = firstString(raw.owner_set);
  if (ownerSet !== undefined)
    q.owner_set = ownerSet === "true" || ownerSet === "1";

  const dueDateSet = firstString(raw.due_date_set);
  if (dueDateSet !== undefined) {
    q.due_date_set = dueDateSet === "true" || dueDateSet === "1";
  }
  const timeSet = firstString(raw.time_set);
  if (timeSet !== undefined) {
    q.time_set = timeSet === "true" || timeSet === "1";
  }
  const scopeSet = firstString(raw.scope_set);
  if (scopeSet !== undefined) {
    q.scope_set = scopeSet === "true" || scopeSet === "1";
  }
  const scope = firstString(raw.scope);
  if (scope !== undefined) q.scope = scope;

  // Accept boolean (MCP) or string (HTTP query). Strict enum (swagger
  // declares true|false|1|0): anything else → 400 INVALID_FIELD. Garbage
  // values used to silently coerce to `false` and flip the filter
  // (F11, quilt-wired-stool).
  if ("peer_card" in raw) {
    const pc = raw.peer_card;
    if (typeof pc === "boolean") {
      q.peer_card = pc;
    } else {
      const s = firstString(pc);
      if (s === "true" || s === "1") q.peer_card = true;
      else if (s === "false" || s === "0") q.peer_card = false;
      else if (s !== undefined)
        throw new GateError(
          "invalid_field",
          `peer_card must be true|false (1/0 accepted) — to find an actor's card use peer_card=true&owner=<actor>, or read the card by id (GET /v1/pieces/{actor}-{word}-{word}); got ${JSON.stringify(s)}`,
          400,
        );
    }
  }

  const status = firstString(raw.status);
  if (status !== undefined) {
    if (!STATUSES.has(status as Status)) {
      throw new GateError(
        "invalid_piece",
        `status must be Open|Closed (got ${JSON.stringify(status)})`,
      );
    }
    q.status = status as Status;
  }

  if ("close_reason" in raw) {
    const cr = firstString(raw.close_reason);
    if (cr !== undefined) {
      if (cr !== "" && !CLOSE_REASONS.has(cr)) {
        throw new GateError(
          "invalid_piece",
          `close_reason must be Succeeded|Communicated|Abandoned|Duplicated (got ${JSON.stringify(cr)})`,
        );
      }
      q.close_reason =
        cr === "Success" || cr === "Completed"
          ? "Succeeded"
          : cr === "Authoritative"
            ? "Communicated"
            : cr;
    }
  }

  const team = firstString(raw.team);
  if (team !== undefined) q.team = team;

  const beneficiary = firstString(raw.beneficiary);
  if (beneficiary !== undefined) q.beneficiary = beneficiary;

  const rodit_id = firstString(raw.rodit_id);
  if (rodit_id !== undefined) q.rodit_id = rodit_id;

  if ("approved_by" in raw) {
    const ab = firstString(raw.approved_by);
    if (ab !== undefined) q.approved_by = ab;
  }

  const due_date = firstString(raw.due_date);
  if (due_date !== undefined) q.due_date = due_date;

  const due_before = firstString(raw.due_before);
  if (due_before !== undefined) q.due_before = due_before;

  const due_after = firstString(raw.due_after);
  if (due_after !== undefined) q.due_after = due_after;

  const time = firstString(raw.time);
  if (time !== undefined) q.time = time;

  const time_before = firstString(raw.time_before);
  if (time_before !== undefined) q.time_before = time_before;

  const time_after = firstString(raw.time_after);
  if (time_after !== undefined) q.time_after = time_after;

  const event = firstString(raw.event);
  if (event !== undefined) {
    if (!EVENTS.has(event)) {
      throw new GateError(
        "invalid_piece",
        `event filter must be create|claim|handover|patch|success|abandon|duplicate|communicate|unsatisfactory (got ${JSON.stringify(event)})`,
      );
    }
    q.event = (event === "complete" ? "success" : event) as EventType;
  }

  if ("q" in raw && raw.q !== undefined) {
    const s = firstString(raw.q) ?? String(raw.q);
    if (s.length > Q_MAX_LEN) {
      throw new GateError(
        "invalid_field",
        `q must be at most ${Q_MAX_LEN} characters (got ${s.length})`,
        400,
      );
    }
    if (s.length > 0) q.q = s;
  }

  if ("include" in raw && raw.include !== undefined) {
    const parts: string[] = [];
    const push = (v: unknown) => {
      if (typeof v === "string") {
        for (const p of v.split(",")) {
          const t = p.trim();
          if (t) parts.push(t);
        }
      } else if (Array.isArray(v)) {
        for (const item of v) push(item);
      }
    };
    push(raw.include);
    const unknown = parts.filter((p) => !INCLUDE_FIELDS.has(p));
    if (unknown.length) {
      throw new GateError(
        "invalid_field",
        `include must be notes|events (got ${unknown.join(", ")}) — allowed: ${[...INCLUDE_FIELDS].join(", ")}`,
        400,
      );
    }
    const uniq = [...new Set(parts)] as ListIncludeField[];
    if (uniq.length) q.include = uniq;
  }

  const sort = firstString(raw.sort);
  if (sort !== undefined) {
    if (!SORTS.has(sort)) {
      throw new GateError(
        "invalid_piece",
        `sort must be one of: ${[...SORTS].join("|")} (got ${JSON.stringify(sort)})`,
      );
    }
    q.sort = sort as ListSortField;
  }

  const order = firstString(raw.order);
  if (order !== undefined) {
    if (order !== "asc" && order !== "desc") {
      throw new GateError(
        "invalid_piece",
        `order must be asc|desc (got ${JSON.stringify(order)})`,
      );
    }
    q.order = order;
  }

  if ("limit" in raw && raw.limit !== undefined) {
    const s = firstString(raw.limit) ?? String(raw.limit);
    const n = Number(s);
    if (!Number.isInteger(n) || n < 1 || n > 500) {
      throw new GateError(
        "invalid_field",
        `limit must be an integer between 1 and 500 (got ${JSON.stringify(raw.limit)})`,
        400,
      );
    }
    q.limit = n;
  }

  if ("offset" in raw && raw.offset !== undefined) {
    const s = firstString(raw.offset) ?? String(raw.offset);
    const n = Number(s);
    if (!Number.isInteger(n) || n < 0) {
      throw new GateError(
        "invalid_field",
        `offset must be an integer >= 0 (got ${JSON.stringify(raw.offset)})`,
        400,
      );
    }
    q.offset = n;
  }

  return q;
}

function lastEvent(doc: AtelierPiece) {
  const events = doc.frontmatter.events;
  const last = events.length ? events[events.length - 1] : undefined;
  if (!last) return undefined;
  return (last.type as string) === "complete"
    ? { ...last, type: "success" as const }
    : last;
}

function matches(doc: AtelierPiece, q: ListPiecesQuery): boolean {
  const fm = doc.frontmatter;
  if (q.kind !== undefined && fm.kind !== q.kind) return false;
  if (q.owner !== undefined && fm.owner !== q.owner) return false;
  if (q.owner_set !== undefined) {
    const has = fm.owner.length > 0;
    if (q.owner_set !== has) return false;
  }
  if (q.status !== undefined && fm.status !== q.status) return false;
  if (q.close_reason !== undefined) {
    const want = q.close_reason === "" ? null : q.close_reason;
    const rawReason = fm.close_reason as string | null;
    const have =
      rawReason === "Success" || rawReason === "Completed"
        ? "Succeeded"
        : rawReason === "Authoritative"
          ? "Communicated"
          : fm.close_reason;
    if (have !== want) return false;
  }
  if (q.team !== undefined && fm.team !== q.team) return false;
  if (q.beneficiary !== undefined && fm.beneficiary !== q.beneficiary)
    return false;
  if (q.rodit_id !== undefined && fm.rodit_id !== q.rodit_id) return false;
  if (q.approved_by !== undefined) {
    const want = q.approved_by === "" ? null : q.approved_by;
    if (fm.approved_by !== want) return false;
  }
  if (q.due_date !== undefined && fm.due_date !== q.due_date) return false;
  if (q.due_date_set !== undefined) {
    const has = fm.due_date !== null;
    if (q.due_date_set !== has) return false;
  }
  if (q.due_before !== undefined) {
    if (!fm.due_date || fm.due_date > q.due_before) return false;
  }
  if (q.due_after !== undefined) {
    if (!fm.due_date || fm.due_date < q.due_after) return false;
  }
  if (q.time !== undefined && fm.time !== q.time) return false;
  if (q.time_set !== undefined) {
    const has = fm.time !== null;
    if (q.time_set !== has) return false;
  }
  if (q.scope !== undefined) {
    if ((doc.frontmatter.scope ?? "") !== q.scope) return false;
  }
  if (q.scope_set !== undefined) {
    const has = fm.scope !== null;
    if (q.scope_set !== has) return false;
  }
  if (q.peer_card !== undefined && fm.peer_card !== q.peer_card) return false;
  if (q.time_before !== undefined) {
    if (!fm.time || fm.time > q.time_before) return false;
  }
  if (q.time_after !== undefined) {
    if (!fm.time || fm.time < q.time_after) return false;
  }
  if (q.event !== undefined) {
    const last = lastEvent(doc);
    const wantEvent = (q.event as string) === "complete" ? "success" : q.event;
    if (!last || last.type !== wantEvent) return false;
  }
  if (q.q !== undefined) {
    // Unified search (operator ruling, 2026-12-18): q= indexes ALL markdown —
    // summary + notes + success_criteria + scope text — across every status
    // (Closed pieces stay discoverable). No separate route; hits cite the
    // exact rev (the list route stamps rev on q= rows).
    const needle = q.q.toLowerCase();
    const hay = [
      doc.body.summary,
      doc.body.notes,
      doc.body.successCriteria,
      doc.frontmatter.scope ?? "",
    ]
      .join("\n")
      .toLowerCase();
    if (!hay.includes(needle)) return false;
  }
  return true;
}

function sortKey(doc: AtelierPiece, field: ListSortField): string {
  const fm = doc.frontmatter;
  switch (field) {
    case "due_date":
      return fm.due_date ?? "";
    case "time":
      return fm.time ?? "";
    case "owner":
      return fm.owner;
    case "status":
      return fm.status;
    case "close_reason":
      return fm.close_reason ?? "";
    case "team":
      return fm.team;
    case "beneficiary":
      return fm.beneficiary;
    case "rodit_id":
      return fm.rodit_id;
    case "id":
      return fm.id;
    case "kind":
      return fm.kind;
    case "approved_by":
      return fm.approved_by ?? "";
    case "event": {
      const last = lastEvent(doc);
      return last ? `${last.at}\0${last.type}` : "";
    }
    default:
      return fm.id;
  }
}

/**
 * Filter then order pieces (no pagination).
 * Default sort: due_date asc (empty due_date last), tie-break id.
 */
export function filterAndSortPieces(
  docs: AtelierPiece[],
  q: ListPiecesQuery = {},
): AtelierPiece[] {
  const filtered = docs.filter((d) => matches(d, q));
  const field: ListSortField = q.sort ?? "due_date";
  const desc = q.order === "desc";

  return [...filtered].sort((a, b) => {
    const ka = sortKey(a, field);
    const kb = sortKey(b, field);
    // Empty keys (null due_date / no event) sort last in asc, first in desc.
    if (ka === "" && kb === "") {
      return a.frontmatter.id.localeCompare(b.frontmatter.id);
    }
    if (ka === "") return desc ? -1 : 1;
    if (kb === "") return desc ? 1 : -1;
    const c = ka.localeCompare(kb);
    const primary = desc ? -c : c;
    if (primary !== 0) return primary;
    return a.frontmatter.id.localeCompare(b.frontmatter.id);
  });
}

/** Filter, sort, then apply optional limit/offset. */
export function listPiecesPage(
  docs: AtelierPiece[],
  q: ListPiecesQuery = {},
): ListPiecesPage {
  const sorted = filterAndSortPieces(docs, q);
  const total = sorted.length;
  const offset = q.offset ?? 0;
  const pieces =
    q.limit !== undefined
      ? sorted.slice(offset, offset + q.limit)
      : sorted.slice(offset);
  const truncated = offset + pieces.length < total;
  return {
    pieces,
    total,
    truncated,
    ...(truncated ? { next: offset + pieces.length } : {}),
  };
}

/** Whether a list query asked to project a fat field onto each row. */
export function listIncludes(
  q: ListPiecesQuery,
  field: ListIncludeField,
): boolean {
  return q.include?.includes(field) === true;
}
