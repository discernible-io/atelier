import matter from "gray-matter";
import { isActorPrefixedId } from "../ids/words.js";
import {
  type AtelierEvent,
  type AtelierPiece,
  type CloseReason,
  type Frontmatter,
  GateError,
  type PieceBody,
  type PieceKind,
  type Status,
} from "../types.js";

const REQUIRED_HEADINGS = [
  "Summary",
  "Success Criteria",
  "Notes",
  "Links",
] as const;

function isStatus(v: unknown): v is Status {
  return v === "Open" || v === "Closed";
}

function isCloseReason(v: unknown): boolean {
  return (
    v === "Succeeded" ||
    v === "Success" || // legacy pre-5.0.0 — normalized to Succeeded
    v === "Completed" || // legacy pre-1.6.1 — normalized to Succeeded
    v === "Communicated" ||
    v === "Authoritative" || // legacy pre-5.0.0 — normalized to Communicated
    v === "Abandoned" ||
    v === "Duplicated"
  );
}

function normalizeCloseReason(v: string): CloseReason {
  if (v === "Success" || v === "Completed") return "Succeeded";
  if (v === "Authoritative") return "Communicated";
  return v as CloseReason;
}

function normalizeEventType(v: string): AtelierEvent["type"] {
  return (v === "complete" ? "success" : v) as AtelierEvent["type"];
}

function isKind(v: unknown): v is PieceKind {
  return v === "work" || v === "team" || v === "workflow";
}

function asString(v: unknown, fallback = ""): string {
  if (v === null || v === undefined) return fallback;
  return String(v);
}

function asNullableString(v: unknown): string | null {
  if (v === null || v === undefined || v === "") return null;
  return String(v);
}

function asOptionalBool(v: unknown): boolean | undefined {
  if (v === true || v === "true" || v === "1" || v === 1) return true;
  if (v === false || v === "false" || v === "0" || v === 0) return false;
  return undefined;
}

/** Explicit YAML wins; else derive from legacy `{actor|rodit}-word-word` ids. */
function resolvePeerCard(
  data: Record<string, unknown>,
  kind: PieceKind,
  id: string,
  owner: string,
  rodit_id: string,
): boolean {
  const explicit = asOptionalBool(data.peer_card);
  if (explicit !== undefined) return explicit;
  if (kind !== "work") return false;
  if (owner && isActorPrefixedId(id, owner)) return true;
  if (rodit_id && isActorPrefixedId(id, rodit_id)) return true;
  return false;
}

function parseEvents(raw: unknown): AtelierEvent[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((e) => {
    const row = e as Record<string, unknown>;
    return {
      at: asString(row.at),
      by: asString(row.by),
      type: normalizeEventType(asString(row.type)),
      ...(row.duplicate_of ? { duplicate_of: asString(row.duplicate_of) } : {}),
      ...(Array.isArray(row.changed_fields)
        ? { changed_fields: row.changed_fields.map(String) }
        : {}),
    };
  });
}

export function extractSections(markdownBody: string): PieceBody {
  const lines = markdownBody.replace(/^\uFEFF/, "").split(/\r?\n/);
  const sections: Record<string, string[]> = {};
  let current: string | null = null;

  for (const line of lines) {
    const m = /^##\s+(.+?)\s*$/.exec(line);
    if (m) {
      current = m[1];
      if (!sections[current]) sections[current] = [];
      continue;
    }
    if (current) sections[current].push(line);
  }

  for (const h of REQUIRED_HEADINGS) {
    if (!(h in sections)) {
      throw new GateError("invalid_piece", `Missing required heading ## ${h}`);
    }
  }

  const extra = Object.keys(sections).filter(
    (k) => !(REQUIRED_HEADINGS as readonly string[]).includes(k),
  );
  if (extra.length) {
    throw new GateError(
      "invalid_piece",
      `Unexpected headings: ${extra.join(", ")} — body fields must not contain markdown heading lines (lines starting with #); those are reserved for the Summary/Success Criteria/Notes/Links sections. Move logs under Notes as plain text or lists`,
    );
  }

  return {
    summary: sections.Summary.join("\n").trim(),
    successCriteria: sections["Success Criteria"].join("\n").trim(),
    notes: sections.Notes.join("\n").trim(),
    links: sections.Links.join("\n").trim(),
  };
}

export function normalizeFrontmatter(
  data: Record<string, unknown>,
): Frontmatter {
  if (!isKind(data.kind)) {
    throw new GateError("invalid_piece", "kind must be work|team|workflow");
  }
  if (!isStatus(data.status)) {
    throw new GateError("invalid_piece", "status must be Open|Closed");
  }
  const close = data.close_reason;
  if (
    close !== null &&
    close !== undefined &&
    close !== "" &&
    !isCloseReason(close)
  ) {
    throw new GateError(
      "invalid_piece",
      "close_reason must be Succeeded|Communicated|Abandoned|Duplicated, or null on Open pieces",
    );
  }

  const owner = asString(data.owner);
  const events = parseEvents(data.events);
  // Legacy docs: backfill rodit_id from owner, then create event actor.
  const rodit_id =
    asString(data.rodit_id) ||
    owner ||
    (events[0]?.type === "create" ? events[0].by : "") ||
    "";

  const id = asString(data.id);
  const fm: Frontmatter = {
    id,
    kind: data.kind,
    status: data.status,
    close_reason:
      close === null || close === undefined || close === ""
        ? null
        : normalizeCloseReason(close as string),
    rodit_id,
    owner,
    // 1.9.0: beneficiary replaces user; dual-read legacy YAML `user`.
    beneficiary: asString(
      data.beneficiary !== undefined && data.beneficiary !== null
        ? data.beneficiary
        : data.user,
    ),
    team: asString(data.team),
    due_date: asNullableString(data.due_date),
    time: asNullableString(data.time),
    scope: asNullableString(data.scope),
    approved_by: asNullableString(data.approved_by),
    inspired_by: asNullableString(data.inspired_by),
    duplicate_of: asNullableString(data.duplicate_of),
    peer_card: resolvePeerCard(data, data.kind, id, owner, rodit_id),
    events,
  };

  if (!fm.id) throw new GateError("invalid_piece", "id is required");
  return fm;
}

export function parsePiece(path: string, raw: string): AtelierPiece {
  const parsed = matter(raw);
  const frontmatter = normalizeFrontmatter(
    parsed.data as Record<string, unknown>,
  );
  const body = extractSections(parsed.content);
  return { path, frontmatter, body, raw };
}

export function renderPiece(frontmatter: Frontmatter, body: PieceBody): string {
  // js-yaml rejects `undefined`; coerce so missing fields never 500.
  const data = {
    id: frontmatter.id ?? "",
    kind: frontmatter.kind,
    status: frontmatter.status,
    close_reason: frontmatter.close_reason ?? null,
    rodit_id: frontmatter.rodit_id ?? "",
    owner: frontmatter.owner ?? "",
    beneficiary: frontmatter.beneficiary ?? "",
    team: frontmatter.team ?? "",
    due_date: frontmatter.due_date ?? null,
    time: frontmatter.time ?? null,
    scope: frontmatter.scope ?? null,
    approved_by: frontmatter.approved_by ?? null,
    inspired_by: frontmatter.inspired_by ?? null,
    duplicate_of: frontmatter.duplicate_of ?? null,
    peer_card: frontmatter.peer_card === true,
    events: frontmatter.events ?? [],
  };
  const bodyMd = [
    "## Summary",
    "",
    body.summary ?? "",
    "",
    "## Success Criteria",
    "",
    body.successCriteria ?? "",
    "",
    "## Notes",
    "",
    body.notes ?? "",
    "",
    "## Links",
    "",
    body.links ?? "",
    "",
  ].join("\n");
  return matter.stringify(bodyMd, data);
}

export function pathFor(kind: PieceKind, id: string): string {
  if (kind === "workflow") {
    // Legacy GATE_CHANGELOG path removed in 1.9.5 — skill deltas live on WORKFLOW.
    return "meta/workflow.md";
  }
  if (kind === "team") return `teams/${id}.md`;
  return `work/${id}.md`;
}
