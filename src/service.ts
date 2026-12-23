import path from "node:path";
import { fileURLToPath } from "node:url";
import { isPassportTokenId } from "./auth/rodit-id.js";
import type { AuthConfig } from "./auth/users.js";
import { assertKnownActor, isKnownActor } from "./auth/users.js";
import {
  type CommitSignatureFields,
  assertClaimMatchesMutation,
  canonicalEventRequest,
  canonicalRequest,
  filesignTrailerLine,
  normalizeFilesignInput,
  sha256Hex,
  signatureFieldsFromMessage,
  verifyActorFilesign,
} from "./docs/filesign.js";
import {
  appendMember,
  appendReciprocalLink,
  hasMember,
  memberLine,
  parseMembers,
  removeReciprocalLink,
} from "./docs/links.js";
import { parsePiece, pathFor, renderPiece } from "./docs/parse.js";
import {
  type ListPiecesPage,
  type ListPiecesQuery,
  listPiecesPage,
} from "./docs/query.js";
import {
  isAllowedPushUrl,
  isOpenPeerCardForActor,
  parseWebhookLink,
} from "./feed/peer-card.js";
import { diffChangedFields, pieceCommitHistory } from "./feed/project.js";
import type { FileChange, RepoStore } from "./git/types.js";
import {
  GATE_CHANGELOG_PATH,
  catchUpGateChangelogNotes,
  deployedVersionNeedsUpdate,
  parseDeployedSkillVersion,
  seedGateChangelogNotes,
} from "./http/gate-changelog.js";
import { SKILL_VERSION } from "./http/skill-content.js";
import {
  isActorPrefixedId,
  newActorPrefixedId,
  newDocId,
} from "./ids/words.js";
import { logger } from "./logging/logger.js";
import {
  beneficiaryNamesActor,
  resolveBeneficiaryActor,
} from "./policy/beneficiary.js";
import {
  duplicateCreateWarnings,
  normalizeSummaryForMatch,
} from "./policy/duplicates.js";
import {
  assertFireableEventType,
  assertWorkEventTransition,
} from "./policy/events.js";
import {
  AUTHORITATIVE_DUE_DATE,
  type FireableEventType,
  SYSTEM_TEAM_ID,
  assertAntiZombie,
  assertApprovedByActor,
  assertCanAct,
  assertCanClaimWork,
  assertDueDateNotPast,
  assertWorkRequiredFields,
  closedEditWarning,
  isActive,
  isBacklog,
  isOverdue,
  isPlannedBacklog,
  isPlannedOverdue,
  isUnplannedBacklog,
  overdueWarning,
  peerCardIdMismatchWarning,
  sortByDueDateAsc,
  staleClaimWarning,
} from "./policy/rules.js";
import {
  checkWorkflowDrift,
  formatWorkflowMirrorNotes,
  formatWorkflowMirrorSuccessCriteria,
  joinWorkflowNotes,
  splitWorkflowNotes,
} from "./policy/workflow.js";
import {
  IdempotencyStore,
  idempotencyRequestHash,
} from "./store/idempotency.js";
import type { WatchStore } from "./store/watches.js";
import {
  type AtelierEvent,
  type AtelierPiece,
  type Frontmatter,
  GateError,
  type PieceBody,
} from "./types.js";

type ServiceOptions = {
  requireBaseSha?: boolean;
  auth?: AuthConfig;
  /** Bootstrap: allow creating work before any team exists when true. */
  allowMissingTeamBootstrap?: boolean;
  /** Durable idempotency directory on the data mount. */
  idempotencyDir?: string;
  /** Optional feed watches — beneficiary auto-subscribe on register / complete. */
  watches?: WatchStore;
  /**
   * Actors allowed to POST /v1/ops/repair. Default: `admin` when that actor
   * is allowlisted; override with ATELIER_REPAIR_ACTORS.
   */
  repairActors?: string[];
};

type CreateWorkInput = {
  beneficiary: string;
  /** Optional — defaults to the membership-exempt system team (id "atelier"). */
  team?: string;
  owner?: string;
  due_date?: string | null;
  /** Optional HH:MM (24h); meaning is caller-defined. */
  time?: string | null;
  /** Optional freeform scope tag; meaning is caller-defined. */
  scope?: string | null;
  inspired_by?: string | null;
  summary: string;
  successCriteria: string;
  notes?: string;
  links?: string;
  base_sha: string;
  idempotency_key?: string;
  /**
   * Optional explicit id. For peer-cards must be `{actor}-{word}-{word}`
   * (session actor as first segment). Ordinary creates omit this (3-word id).
   */
  id?: string;
  /** Create a peer-card (`{actor}-{word}-{word}`); arms federated push resolve. */
  peer_card?: boolean;
  /**
   * With peer_card: abandon the actor's prior Open peer-card in the same
   * commit, then create the new one (live create-path regression / URL rotate).
   */
  replace_peer_card?: boolean;
  /** Optional identyclaw.filesign.v1 package (federated actors only). */
  filesign?: unknown;
  /** JCS canonical request string (op + body minus filesign) — computed by the transport. */
  signingRequest?: string;
  /** Federated session's Passport token id (JWT sub peer id) — identity binding. */
  signingRoditId?: string;
};

/**
 * Empty-clearing nuance: JSON `null` is the canonical "clear" for optional
 * date/time fields, but the error messages say "or empty" — and clients
 * naturally send `""`. Normalize `""` -> null at the mutation entry points
 * so the teaching message stays true. Claim stays strict (a real date is
 * the point of claiming).
 */
function normalizeDueDateInput(v: string | null | undefined): string | null {
  return v === "" ? null : (v ?? null);
}
function normalizeTimeInput(v: string | null | undefined): string | null {
  return v === "" ? null : (v ?? null);
}
function normalizeScopeInput(v: string | null | undefined): string | null {
  return v === "" ? null : (v ?? null);
}

/** Ids never carry control characters (router decoding must not silently
 * transform the request shape — see get()). Plain codepoint check: no
 * control bytes in a regex literal, no RegExp-constructor lint either. */
function hasControlChars(s: string): boolean {
  return [...s].some((c) => {
    const n = c.charCodeAt(0);
    return n < 0x20 || n === 0x7f;
  });
}

/** One batch op — the single mutation surface (create/claim/patch/event). */
type BatchOp = {
  op: "create_work" | "claim" | "patch" | "event";
  due_date?: string;
  type?: string;
  duplicate_of?: string;
  fields?: Partial<PatchWorkInput> & Partial<CreateWorkInput>;
  /** Flat field shape (equivalent to fields; `fields` wins on conflict). */
  beneficiary?: string;
  team?: string;
  summary?: string;
  success_criteria?: string;
  notes?: string;
  links?: string;
  owner?: string;
  inspired_by?: string;
  time?: string | null;
  scope?: string | null;
  id?: string;
  peer_card?: boolean;
  replace_peer_card?: boolean;
  /**
   * Per-target content freshness (multi-piece batches): echo the piece's
   * `rev` for THIS op's target. Meaningless (rejected) on a piece created
   * in the same bundle — it has no content revision yet.
   */
  if_match?: string;
};

/** Bundle caps — one commit must not become a commit bomb (threat model T4). */
const MAX_BATCH_OPS = 32;
const MAX_BATCH_PIECES = 16;

/**
 * Evolving in-bundle state for one touched piece: fm/body mutate op-by-op;
 * `origFm` keeps the pre-bundle snapshot for side-effect diffing (takeover
 * notifications, beneficiary watch sync). `created` marks pieces born inside
 * the bundle (no content revision yet — per-op if_match rejected).
 */
type BatchDoc = {
  path: string;
  fm: Frontmatter;
  body: PieceBody;
  origFm: Frontmatter;
  created: boolean;
  claimed: boolean;
  completed: boolean;
};

const BATCH_OP_KEYS = new Set([
  "op",
  "due_date",
  "time",
  "scope",
  "type",
  "duplicate_of",
  "text",
  "fields",
  "beneficiary",
  "team",
  "summary",
  "success_criteria",
  "notes",
  "links",
  "owner",
  "inspired_by",
  "id",
  "peer_card",
  "replace_peer_card",
  "if_match",
]);

/** Fields excluded from Idempotency-Key body fingerprint (auth / transport). */
const IDEM_FINGERPRINT_SKIP = new Set([
  "idempotency_key",
  "filesign",
  "signingRequest",
  "signingRoditId",
]);

/** Parse trims Notes/Summary, so whitespace-only writes read back as empty. */
function isBlankFieldWrite(value: unknown): boolean {
  return typeof value === "string" && value.trim() === "";
}

function assertEmptyWipeGuard(
  confirmEmpty: boolean | undefined,
  nextNotes: string | undefined,
  nextSummary: string | undefined,
  currentNotes: string,
  currentSummary: string,
): void {
  if (confirmEmpty === true) return;
  if (
    (isBlankFieldWrite(nextNotes) && currentNotes) ||
    (isBlankFieldWrite(nextSummary) && currentSummary)
  ) {
    throw new GateError(
      "invalid_piece",
      "this PATCH would set Notes/Summary to EMPTY on non-empty content — if you read empty content, your read was degraded: re-read the piece first; to clear intentionally, resend with confirm_empty: true",
      400,
    );
  }
}

/** Stable request shape for idempotency conflict detection. */
function idempotencyFingerprint(input: unknown): unknown {
  if (!input || typeof input !== "object" || Array.isArray(input)) return input;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
    if (IDEM_FINGERPRINT_SKIP.has(k)) continue;
    out[k] = v;
  }
  return out;
}

/** Batch ops are strict: unknown keys are rejected by name (no silent-200). */
function assertBatchOpShape(op: BatchOp): void {
  const unknown = Object.keys(op).filter((k) => !BATCH_OP_KEYS.has(k));
  if (unknown.length) {
    const topLevelHint =
      unknown.includes("base_sha") || unknown.includes("expected_version")
        ? " — `base_sha` / `expected_version` belong on the batch body, not inside ops[]"
        : "";
    throw new GateError(
      "invalid_field",
      `unknown batch op field(s): ${unknown.join(", ")} — allowed: ${[...BATCH_OP_KEYS].join(", ")}${topLevelHint}`,
      400,
    );
  }
}

/** Flat op-level keys act as fields; explicit `fields` wins on conflict. */
function batchOpFields(
  op: BatchOp,
): Partial<PatchWorkInput> & Partial<CreateWorkInput> {
  const flat = {
    ...(op.beneficiary !== undefined ? { beneficiary: op.beneficiary } : {}),
    ...(op.team !== undefined ? { team: op.team } : {}),
    ...(op.summary !== undefined ? { summary: op.summary } : {}),
    ...(op.success_criteria !== undefined
      ? { successCriteria: op.success_criteria }
      : {}),
    ...(op.notes !== undefined ? { notes: op.notes } : {}),
    ...(op.links !== undefined ? { links: op.links } : {}),
    ...(op.owner !== undefined ? { owner: op.owner } : {}),
    ...(op.inspired_by !== undefined ? { inspired_by: op.inspired_by } : {}),
    ...(op.due_date !== undefined ? { due_date: op.due_date } : {}),
    ...(op.time !== undefined ? { time: op.time } : {}),
    ...(op.scope !== undefined ? { scope: op.scope } : {}),
    ...(op.id !== undefined ? { id: op.id } : {}),
    ...(op.peer_card !== undefined ? { peer_card: op.peer_card } : {}),
    ...(op.replace_peer_card !== undefined
      ? { replace_peer_card: op.replace_peer_card }
      : {}),
  };
  return { ...flat, ...(op.fields ?? {}) };
}

type PatchWorkInput = {
  id: string;
  base_sha: string;
  /** Rejected if present and would change immutable rodit_id. */
  rodit_id?: string;
  /** Content precondition: piece's current rev (latest commit sha on the piece). */
  if_match?: string;
  /** Required confirmation when a whole-field write would EMPTY non-empty content. */
  confirm_empty?: boolean;
  owner?: string;
  beneficiary?: string;
  team?: string;
  due_date?: string | null;
  /** Optional HH:MM (24h); meaning is caller-defined. */
  time?: string | null;
  /** Optional freeform scope tag; meaning is caller-defined; "" clears. */
  scope?: string | null;
  approved_by?: string | null;
  inspired_by?: string | null;
  summary?: string;
  successCriteria?: string;
  notes?: string;
  links?: string;
  idempotency_key?: string;
  /** Optional identyclaw.filesign.v1 package (federated actors only). */
  filesign?: unknown;
  /** JCS canonical request string (op + body minus filesign) — computed by the transport. */
  signingRequest?: string;
  /** Federated session's Passport token id (JWT sub peer id) — identity binding. */
  signingRoditId?: string;
};

type PieceInventory = {
  tip: string;
  docs: AtelierPiece[];
  byId: Map<string, AtelierPiece>;
  broken: { path: string; error: string }[];
  members: Map<string, string[]>;
};

export class AtelierService {
  private idempotency: IdempotencyStore;
  /** Tip-scoped parsed workshop; rebuilt on tip change or after sync-if-behind. */
  private inventory: PieceInventory | null = null;
  /** Last commit sha touching a path; survives unrelated tip advances. */
  private pathRev = new Map<string, string>();

  constructor(
    private readonly store: RepoStore,
    private readonly opts: ServiceOptions = {},
  ) {
    this.idempotency = new IdempotencyStore(
      opts.idempotencyDir || pathJoinFallback(),
    );
  }

  tip(): string {
    return this.store.tipSha();
  }

  /**
   * Cross-piece Links writes (inspired / duplicated_by) require edit rights on
   * the target piece — not only the caller's piece (CC-0005).
   * Unowned targets have no principal protecting Links, so reciprocal
   * appends from the caller's own mutation are allowed (e.g. duplicate →
   * freshly created survivor, or inspired_by → unowned parent).
   */
  private assertCanWriteReciprocal(actor: string, target: AtelierPiece): void {
    if (!target.frontmatter.owner) return;
    assertCanAct(actor, target, "edit");
  }

  /**
   * P2 (fruit-femur-flag): a Closed target is immutable history — the
   * reciprocal backlink cannot be written there, but CITING it must not
   * abort the caller's own mutation (create/patch/duplicate previously
   * 403-aborted whole). Returns false when the append must degrade: the
   * citing piece still carries the link one-sided in its own frontmatter
   * (inspired_by / duplicate_of), so lineage survives; only the Closed
   * target's Links section goes without the backlink. Owned OPEN targets
   * still require edit rights (CC-0005 unchanged).
   */
  private reciprocalAppend(actor: string, target: AtelierPiece): boolean {
    if (target.frontmatter.status === "Closed") return false;
    this.assertCanWriteReciprocal(actor, target);
    return true;
  }

  /**
   * Multi-replica readiness: if this process's worktree lags the shared SoT
   * (bare HEAD / origin), sync once then rebuild. Warm path is one tip compare.
   */
  private ensureInventory(): PieceInventory {
    const upstream = this.store.upstreamTipSha();
    if (this.inventory?.tip === upstream) return this.inventory;

    const wtTip = this.store.tipSha();
    if (wtTip !== upstream) {
      this.store.syncFromBare();
      this.pathRev.clear();
      this.inventory = null;
    }

    const tip = this.store.tipSha();
    if (this.inventory?.tip === tip) return this.inventory;

    const docs: AtelierPiece[] = [];
    const byId = new Map<string, AtelierPiece>();
    const broken: { path: string; error: string }[] = [];
    const members = new Map<string, string[]>();

    for (const p of this.store.listMarkdownFiles()) {
      const raw = this.store.readFile(p);
      if (!raw) continue;
      try {
        const doc = parsePiece(p, raw);
        docs.push(doc);
        byId.set(doc.frontmatter.id, doc);
        if (doc.frontmatter.kind === "team") {
          members.set(doc.frontmatter.id, parseMembers(doc.body.links));
        }
      } catch (e) {
        broken.push({
          path: p,
          error: e instanceof Error ? e.message : String(e),
        });
      }
    }

    this.inventory = { tip, docs, byId, broken, members };
    return this.inventory;
  }

  private invalidateInventory(): void {
    this.inventory = null;
  }

  /**
   * Local write: record path revs and patch the warm inventory in place.
   * A full rebuild here made the post-commit feed tick re-read every piece
   * before the next HTTP request could run.
   */
  private noteWrite(sha: string, paths: string[]): void {
    for (const p of paths) {
      this.pathRev.set(p, sha);
    }
    this.refreshInventoryPaths(sha, paths);
  }

  /** Drop one path from the warm inventory maps (delete or pre-replace). */
  private dropInventoryPath(inv: PieceInventory, relPath: string): void {
    const idx = inv.docs.findIndex((d) => d.path === relPath);
    if (idx >= 0) {
      const old = inv.docs[idx];
      if (old) {
        inv.byId.delete(old.frontmatter.id);
        if (old.frontmatter.kind === "team") {
          inv.members.delete(old.frontmatter.id);
        }
      }
      inv.docs.splice(idx, 1);
    }
    inv.broken = inv.broken.filter((b) => b.path !== relPath);
  }

  /**
   * Apply a local commit to the warm inventory. Copy-on-write so callers
   * that still hold the pre-write `listAll()` array (duplicate scan) do
   * not see the new piece. Falls back to a full rebuild on the next read
   * when the cache is cold or the tip moved out from under this write.
   */
  private refreshInventoryPaths(sha: string, paths: string[]): void {
    const inv = this.inventory;
    if (!inv) return;
    const tip = this.store.tipSha();
    if (tip !== sha) {
      this.inventory = null;
      return;
    }
    const next: PieceInventory = {
      tip,
      docs: [...inv.docs],
      byId: new Map(inv.byId),
      broken: [...inv.broken],
      members: new Map(inv.members),
    };
    for (const relPath of paths) {
      this.dropInventoryPath(next, relPath);
      const raw = this.store.readFile(relPath);
      if (!raw) continue;
      try {
        const doc = parsePiece(relPath, raw);
        next.docs.push(doc);
        next.byId.set(doc.frontmatter.id, doc);
        if (doc.frontmatter.kind === "team") {
          next.members.set(doc.frontmatter.id, parseMembers(doc.body.links));
        }
      } catch (e) {
        next.broken.push({
          path: relPath,
          error: e instanceof Error ? e.message : String(e),
        });
      }
    }
    next.docs.sort((a, b) => a.path.localeCompare(b.path));
    this.inventory = next;
  }

  private commitChanges(
    changes: FileChange[],
    message: string,
    actor: string,
    baseSha: string,
    trailer?: string,
  ): string {
    const sha = this.store.writeFiles(
      changes,
      message,
      actor,
      baseSha,
      trailer,
    );
    this.noteWrite(
      sha,
      changes.map((c) => c.path),
    );
    return sha;
  }

  /**
   * Phase 2 mutation critical section: the store's `commitUnderLock` runs
   * sync → CAS-check → `fn` (read state + validate + build changes) → write
   * → commit under ONE lock acquisition and ONE syncFromBare. Validation
   * therefore runs on post-sync state under the lock — no stale-read window,
   * no double sync per mutation. `fn` must be synchronous and touch the
   * store only (no nested lock acquisition, no awaits).
   */
  private commitViaLock<T>(
    baseSha: string,
    actor: string,
    fn: () => {
      changes: FileChange[];
      message: string;
      trailer?: string;
      result: T;
    },
  ): { sha: string; result: T } {
    let paths: string[] = [];
    const out = this.store.commitUnderLock(baseSha, actor, () => {
      const r = fn();
      paths = r.changes.map((c) => c.path);
      return r;
    });
    this.noteWrite(out.sha, paths);
    return out;
  }

  /** Repo access for read-path projections (feed); the gate stays sole writer. */
  get repo(): RepoStore {
    return this.store;
  }

  /**
   * Optional actor signature: verify the identyclaw.filesign.v1 package
   * BEFORE committing (like assertRenderable) and return the commit
   * trailer line. `signingRequest` is the JCS canonical request string
   * (op + raw body minus filesign) — the exact bytes the actor signed,
   * computed by the transport layer. Absent filesign = unsigned mutation
   * (the default). Federated identity binding — the actor's RODiT id comes
   * from, in order: the session's peer token id (JWT compound sub, set by
   * the auth middleware — never the gate-stamped rodit_id claim), the
   * ATELIER_USER_RODITS mapping, or the actor id itself when token-id
   * shaped (federated peers). API-key-only actors cannot sign.
   * CAS binding: envelope.addressee === "atelier:<base_sha>"; content
   * binding: envelope.hash === sha256(signingRequest).
   */
  private filesignTrailer(
    actor: string,
    filesign: unknown,
    signingRequest: string | undefined,
    baseSha: string,
    sessionRoditId: string | undefined,
    mutation: { op: string; eventType?: string },
  ): string | undefined {
    if (filesign === undefined || filesign === null || filesign === "") {
      return undefined;
    }
    const pkg = normalizeFilesignInput(filesign);
    if (!signingRequest) {
      throw new GateError(
        "invalid_signature",
        "signing_request required when filesign is present (canonicalRequest of the body)",
        400,
      );
    }
    const actorRoditId =
      sessionRoditId ||
      this.opts.auth?.actorToRodit.get(actor) ||
      (isPassportTokenId(actor) ? actor : "");
    if (!actorRoditId) {
      throw new GateError(
        "invalid_signature",
        "filesign requires federated (Passport/RODiT) login; API-key-only actors cannot sign",
        400,
      );
    }
    verifyActorFilesign({
      pkg,
      canonicalRequest: signingRequest,
      baseSha,
      actorRoditId,
    });
    assertClaimMatchesMutation(pkg, mutation.op, mutation.eventType);
    return filesignTrailerLine(pkg, signingRequest);
  }

  /**
   * Commit-level signature verification for ANY caller (passport holder or
   * not): replay every Filesign trailer on the doc's history offline —
   * agentSig over the JCS envelope + request-hash match. The optional
   * on-chain roditId↔publicKey binding is available to any verifier via
   * @rodit/verify-signature's NEAR RPC mode.
   */
  attestations(
    idOrPath: string,
    limit = 50,
    before?: string,
  ): {
    path: string;
    attestations: ({
      seq: string;
      at: string;
      by: string;
      type: string;
    } & CommitSignatureFields)[];
    before?: string;
    next_before?: string;
  } {
    let doc: AtelierPiece | undefined;
    try {
      doc = this.get(idOrPath);
    } catch {
      doc = undefined;
    }
    const docPath = doc?.path ?? idOrPath;
    const cap = Math.max(1, Math.min(limit, 200));
    const log = this.store.logCommits({ maxCommits: 5000 });
    const out: ReturnType<AtelierService["attestations"]>["attestations"] = [];
    let skipping = Boolean(before);
    for (const commit of log) {
      if (out.length >= cap) break;
      if (skipping) {
        if (
          before &&
          (commit.sha === before ||
            (before.length >= 7 && commit.sha.startsWith(before)))
        ) {
          skipping = false;
        }
        continue;
      }
      const change = commit.changes.find((c) => c.path === docPath);
      if (!change) continue;
      out.push({
        seq: commit.sha,
        at: commit.at,
        by: commit.actor ?? "unknown",
        type: change.status,
        ...signatureFieldsFromMessage(commit.message),
      });
    }
    return {
      path: docPath,
      attestations: out,
      ...(before ? { before } : {}),
      ...(out.length >= cap ? { next_before: out[out.length - 1]?.seq } : {}),
    };
  }

  /**
   * Signature summary for the piece revision the reader is looking at.
   * `attested` describes THAT commit only — later unsigned commits never
   * inherit an older signature. Signed revisions also carry `filesign`,
   * the stored trailer package. When the viewed revision is unsigned,
   * `last_signed` names the newest older signed commit, if any, without
   * embedding that older package.
   */
  pieceSignature(
    idOrPath: string,
    atSha?: string,
  ): CommitSignatureFields & {
    rev: string | null;
    by?: string;
    last_signed?: {
      seq: string;
      at: string;
      by: string;
    } & CommitSignatureFields;
  } {
    let doc: AtelierPiece | undefined;
    try {
      doc = this.get(idOrPath);
    } catch {
      doc = undefined;
    }
    const docPath = doc?.path ?? idOrPath;
    const log = this.store.logCommits({ maxCommits: 5000 });
    const touching = log.filter((c) =>
      c.changes.some((ch) => ch.path === docPath),
    );
    let start = 0;
    if (atSha) {
      const idx = touching.findIndex(
        (c) => c.sha === atSha || c.sha.startsWith(atSha),
      );
      if (idx < 0) {
        return { rev: atSha, attested: false };
      }
      start = idx;
    }
    const current = touching[start];
    if (!current) return { rev: null, attested: false };
    const fields = signatureFieldsFromMessage(current.message);
    const summary: ReturnType<AtelierService["pieceSignature"]> = {
      rev: current.sha,
      by: current.actor ?? "unknown",
      ...fields,
    };
    if (!fields.attested) {
      for (let i = start + 1; i < touching.length; i++) {
        const older = touching[i];
        if (!older) continue;
        const olderFields = signatureFieldsFromMessage(older.message);
        if (!olderFields.attested) continue;
        summary.last_signed = {
          seq: older.sha,
          at: older.at,
          by: older.actor ?? "unknown",
          attested: olderFields.attested,
          who: olderFields.who,
          claimType: olderFields.claimType,
          ...(olderFields.claimStatement
            ? { claimStatement: olderFields.claimStatement }
            : {}),
          verified: olderFields.verified,
          reasons: olderFields.reasons,
        };
        break;
      }
    }
    return summary;
  }

  /**
   * Dry-run signature check (no commit): returns the gate's canonical
   * request string + hash + full report, so clients can diff their own
   * canonical form before attempting a mutation. Same checks as
   * filesignTrailer, including the federated identity binding.
   */
  verifyFilesign(
    actor: string,
    body: Record<string, unknown>,
    sessionRoditId?: string,
  ): {
    canonical_request: string;
    hash: string;
    report: ReturnType<typeof verifyActorFilesign>;
  } {
    const op = String(body.op ?? "");
    if (!op) {
      throw new GateError(
        "invalid_signature",
        "op required (create_work|create_team|claim|patch|event|transact|repair)",
        400,
      );
    }
    // Event: type must be in the body for dry-run/verify (HTTP mutation
    // injects path :type). Path-style id is stripped like PATCH.
    if (op === "event" && !body.type) {
      throw new GateError(
        "invalid_signature",
        "event verify requires type (complete|abandon|duplicate|communicate|unsatisfactory) — matches the URL path on POST /v1/work/{id}/events/{type}",
        400,
      );
    }
    const canonical =
      op === "event"
        ? canonicalEventRequest(String(body.type), body)
        : canonicalRequest(op, body);
    // Unsigned dry-run (1.7.0): hand first-time signers the exact bytes to
    // sign — no package required, nothing verified.
    if (
      body.filesign === undefined ||
      body.filesign === null ||
      body.filesign === ""
    ) {
      return {
        canonical_request: canonical,
        hash: sha256Hex(canonical),
        report: {
          ok: true,
          verified: false,
          who: actor,
          reasons: [
            "unsigned dry-run — set envelope.hash = sha256(canonical_request), then signEnvelope(envelope) with your Ed25519 RODiT key and resend in `filesign` (agentSig is over the JCS envelope bytes — not the request or its hash)",
          ],
        },
      };
    }
    const pkg = normalizeFilesignInput(body.filesign);
    const eventType = op === "event" ? String(body.type) : undefined;
    const report = verifyActorFilesign({
      pkg,
      canonicalRequest: canonical,
      baseSha: String(body.base_sha ?? ""),
      actorRoditId:
        sessionRoditId ||
        this.opts.auth?.actorToRodit.get(actor) ||
        (isPassportTokenId(actor) ? actor : ""),
    });
    assertClaimMatchesMutation(pkg, op, eventType);
    return { canonical_request: canonical, hash: sha256Hex(canonical), report };
  }

  /**
   * Multi-op bundle under ONE CAS gate and ONE commit (wishlist #1):
   * POST /v1/work/{id}/transact { ops: [{op:"claim"|"patch"|"event", ...}], base_sha }.
   * Ops apply SEQUENTIALLY against the evolving doc state (claim-then-patch
   * works: after the claim op, owner === actor, so the patch op's owner gate
   * passes). All gating matches the discrete endpoints; the bundle lands as
   * a single commit — no intermediate tip for another agent to race, and a
   * CAS conflict rejects the WHOLE bundle (no partial application).
   */
  transact(
    actor: string,
    id: string,
    ops: BatchOp[],
    base_sha: string,
    signing?: { filesign?: unknown; request?: string; signingRoditId?: string },
    if_match?: string,
  ): {
    doc: AtelierPiece;
    sha: string;
    warnings: string[];
    applied: string[];
    dup_scan?: { considered: number; norm: string };
  } {
    return this.batch(actor, { id, ops }, base_sha, signing, if_match);
  }

  /**
   * Batch — THE mutation path (1.5.0 concept reduction): several changes,
   * ONE commit, one signature, one version check. Ops apply sequentially
   * against the evolving state; a version conflict rejects the WHOLE batch.
   * `id` absent → first op must be create_work (the batch creates the piece
   * and later ops apply to it). claim/patch/event are thin adapters over
   * this; create_team stays separate (normative piece).
   */
  batch(
    actor: string,
    input: {
      id?: string;
      ops: BatchOp[];
      confirm_empty?: boolean;
    },
    base_sha: string,
    signing?: { filesign?: unknown; request?: string; signingRoditId?: string },
    if_match?: string,
  ): {
    doc: AtelierPiece;
    sha: string;
    warnings: string[];
    applied: string[];
    dup_scan?: { considered: number; norm: string };
    /** Piece ids touched by this bundle (present when >1 piece). */
    touched?: string[];
  } {
    // Bundle caps FIRST (threat model T4): one commit must never become a
    // commit bomb — capped ops, capped pieces, rejected before validation.
    if (input.ops.length > MAX_BATCH_OPS) {
      throw new GateError(
        "invalid_field",
        `batch supports at most ${MAX_BATCH_OPS} ops (got ${input.ops.length}) — split the bundle`,
        400,
      );
    }
    for (const op of input.ops) assertBatchOpShape(op);
    const explicitIds = new Set(
      input.ops
        .filter((o) => o.op !== "create_work" && o.id)
        .map((o) => o.id as string),
    );
    const willCreate = !input.id && input.ops[0]?.op === "create_work";
    const pieceCount = explicitIds.size + (input.id ? 1 : willCreate ? 1 : 0);
    if (pieceCount > MAX_BATCH_PIECES) {
      throw new GateError(
        "invalid_field",
        `batch touches at most ${MAX_BATCH_PIECES} pieces (got ${pieceCount}) — split the bundle`,
        400,
      );
    }

    if (!input.id) {
      const first = input.ops[0];
      const everyOpTargeted =
        input.ops.length > 0 && input.ops.every((o) => o.id);
      if (!first || (first.op !== "create_work" && !everyOpTargeted)) {
        throw new GateError(
          "invalid_piece",
          "batch without id requires the first op to be create_work (later ops then apply to the created piece unless they carry their own target id), or every op to carry its target piece id",
          400,
        );
      }
      if (first.op !== "create_work") {
        // Multi-piece over EXISTING pieces: every op carries its target id;
        // the first target is the primary (response `piece`).
        return this.transactExisting(
          actor,
          first.id as string,
          input.ops,
          base_sha,
          signing,
          if_match,
          input.confirm_empty,
        );
      }
      const f = batchOpFields(first);
      const shaIn = this.requireBaseSha(base_sha);
      this.assertActors(actor);
      // Phase 2 + multi-piece: create + all ops validated against EVOLVING
      // multi-doc state INSIDE the single critical section; ONE commit with
      // one render per touched doc.
      const { sha, result } = this.commitViaLock(shaIn, actor, () => {
        const built = this.buildNewWork(actor, {
          beneficiary: f.beneficiary ?? "",
          team: f.team,
          owner: f.owner,
          due_date: f.due_date ?? null,
          time: f.time ?? null,
          scope: f.scope ?? null,
          inspired_by: f.inspired_by ?? null,
          summary: f.summary ?? "",
          successCriteria: f.successCriteria ?? "",
          notes: f.notes,
          links: f.links,
          id: f.id,
          peer_card: f.peer_card,
          replace_peer_card: f.replace_peer_card,
        });
        // Seed evolving state from the create's changes (new piece + any
        // peer-card replace + inspired-parent reciprocal) — later ops that
        // target those docs evolve the SAME state, so the commit renders
        // each doc exactly once with every mutation folded in.
        const createdId = built.fm.id;
        const state = this.seedBatchState(built.changes, createdId);
        const { applied } = this.applyOpsMulti(
          actor,
          state,
          createdId,
          input.ops.slice(1),
          input.confirm_empty === true,
        );
        const appliedAll = ["create_work", ...applied];
        const trailer = this.filesignTrailer(
          actor,
          signing?.filesign,
          signing?.request,
          shaIn,
          signing?.signingRoditId,
          { op: "transact" },
        );
        // ONE commit for the whole suite: one render per touched doc.
        const changes: { path: string; content: string }[] = [];
        for (const evo of state.values()) {
          this.assertRenderable(evo.fm, evo.body);
          changes.push({
            path: evo.path,
            content: renderPiece(evo.fm, evo.body),
          });
        }
        const primary = state.get(createdId);
        if (!primary) {
          throw new GateError(
            "invalid_piece",
            "batch create lost its primary piece (internal)",
            500,
          );
        }
        return {
          changes,
          message: `transact ${appliedAll.join("+")} ${primary.fm.id}`,
          trailer,
          result: { built, state, appliedAll, createdId },
        };
      });
      const { built, state, appliedAll, createdId } = result;
      const primary = state.get(createdId);
      if (!primary) {
        throw new GateError(
          "invalid_piece",
          "batch create lost its primary piece (internal)",
          500,
        );
      }
      const updated = parsePiece(primary.path, this.readRequired(primary.path));
      this.runBatchSideEffects(actor, state);
      if (built.replacedPeerCardId) {
        this.pruneClosedPieceFromWatches(built.replacedPeerCardId);
      }
      return {
        doc: updated,
        sha,
        warnings: [
          ...this.pieceWarnings(updated),
          // S2: the batch create path must carry the same duplicate
          // detection as POST /v1/work (route-dependent behavior was the
          // four-actor mystery: batch users never saw the warning).
          ...duplicateCreateWarnings(
            built.existing,
            built.fm.team,
            built.body.summary,
          ),
        ],
        dup_scan: {
          considered: built.existing.filter(
            (d: AtelierPiece) =>
              d.frontmatter.kind === "work" &&
              d.frontmatter.status === "Open" &&
              d.frontmatter.team === built.fm.team,
          ).length,
          norm: normalizeSummaryForMatch(built.body.summary),
        },
        applied: appliedAll,
        ...(state.size > 1 ? { touched: [...state.keys()] } : {}),
      };
    }
    // Body-id form (the only remaining shape): single-piece-pinned — an op
    // carrying a different target id must use the no-id multi-piece form
    // (teaching error, never silent retargeting).
    for (const op of input.ops) {
      if (op.id && op.id !== input.id) {
        throw new GateError(
          "invalid_piece",
          `op targets "${op.id}" but the batch body pins "${input.id}" — for multi-piece bundles use /v1/batch WITHOUT id (first op create_work, or every op carrying its target id)`,
          400,
        );
      }
    }
    return this.transactExisting(
      actor,
      input.id,
      input.ops,
      base_sha,
      signing,
      if_match,
      input.confirm_empty,
    );
  }

  private transactExisting(
    actor: string,
    id: string,
    ops: BatchOp[],
    base_sha: string,
    signing?: { filesign?: unknown; request?: string; signingRoditId?: string },
    if_match?: string,
    confirmEmpty?: boolean,
  ): {
    doc: AtelierPiece;
    sha: string;
    warnings: string[];
    applied: string[];
    dup_scan?: { considered: number; norm: string };
    touched?: string[];
  } {
    const shaIn = this.requireBaseSha(base_sha);
    this.assertActors(actor);
    if (!ops.length) throw new GateError("invalid_piece", "ops required");
    // NOTE: body-id pinning (op.id === pinned id) is enforced by batch() for
    // the body-id form; this runner serves both forms and routes per-op ids.
    // Phase 2 + multi-piece: read + validate + build changes INSIDE the
    // single critical section (post-sync state under the lock) — the write
    // and the commit land in the same critical section.
    const { sha, result } = this.commitViaLock(shaIn, actor, () => {
      const start = this.get(id);
      this.checkContentFreshness(start, if_match);
      if (start.frontmatter.kind !== "work") {
        throw new GateError("invalid_piece", "transact applies to work pieces");
      }

      const state = new Map<string, BatchDoc>();
      state.set(id, {
        path: start.path,
        fm: { ...start.frontmatter },
        body: { ...start.body },
        origFm: start.frontmatter,
        created: false,
        claimed: false,
        completed: false,
      });
      const { applied } = this.applyOpsMulti(
        actor,
        state,
        id,
        ops,
        confirmEmpty === true,
      );
      const trailer = this.filesignTrailer(
        actor,
        signing?.filesign,
        signing?.request,
        shaIn,
        signing?.signingRoditId,
        { op: "transact" },
      );
      const changes: { path: string; content: string }[] = [];
      for (const evo of state.values()) {
        this.assertRenderable(evo.fm, evo.body);
        changes.push({
          path: evo.path,
          content: renderPiece(evo.fm, evo.body),
        });
      }
      return {
        changes,
        message: `transact ${applied.join("+")} ${id}`,
        trailer,
        result: { state, applied },
      };
    });
    const { state, applied } = result;
    const primary = state.get(id);
    if (!primary) {
      throw new GateError(
        "invalid_piece",
        "batch lost its primary piece (internal)",
        500,
      );
    }
    const updated = parsePiece(primary.path, this.readRequired(primary.path));
    this.runBatchSideEffects(actor, state);
    return {
      doc: updated,
      sha,
      warnings: this.pieceWarnings(updated),
      applied,
      ...(state.size > 1 ? { touched: [...state.keys()] } : {}),
    };
  }

  /**
   * Multi-piece batch helper — replaces applyOps.
   * Apply batch ops SEQUENTIALLY against the EVOLVING multi-doc state (pure
   * with respect to the store: validation + in-memory state only; the caller
   * renders each touched doc once and commits). Each op targets its own piece
   * (`op.id`) or the primary; every op runs the FULL per-op gate set against
   * that target's current evolving state — permissions are never evaluated
   * once per bundle (discipline invariant).
   */
  private applyOpsMulti(
    actor: string,
    state: Map<string, BatchDoc>,
    primaryId: string,
    ops: BatchOp[],
    confirmEmpty = false,
  ): { applied: string[] } {
    const applied: string[] = [];
    const now = () => new Date().toISOString();

    const ensureDoc = (pieceId: string): BatchDoc => {
      const existing = state.get(pieceId);
      if (existing) return existing;
      const doc = this.get(pieceId); // 404 when unknown
      if (doc.frontmatter.kind !== "work") {
        throw new GateError(
          "invalid_piece",
          `batch ops apply to work pieces (${pieceId} is ${doc.frontmatter.kind})`,
          400,
        );
      }
      const evo: BatchDoc = {
        path: doc.path,
        fm: { ...doc.frontmatter },
        body: { ...doc.body },
        origFm: doc.frontmatter,
        created: false,
        claimed: false,
        completed: false,
      };
      state.set(pieceId, evo);
      return evo;
    };

    for (const step of ops) {
      if (step.op === "create_work") {
        throw new GateError(
          "invalid_piece",
          "create_work inside an existing-piece batch is not supported — use /v1/batch without id (create_work must be the first op)",
        );
      }
      // Route: explicit target or the primary. A later op may target a piece
      // the bundle already touched (evolving) or a fresh store doc.
      const targetId = step.id ?? primaryId;
      const evo = ensureDoc(targetId);
      // Per-target content freshness (T5): echo each target's rev.
      if (step.if_match !== undefined) {
        if (evo.created) {
          throw new GateError(
            "invalid_field",
            `if_match on ${targetId} is meaningless — the piece was created in this same bundle and has no content revision yet`,
            400,
          );
        }
        this.checkContentFreshness(
          { path: evo.path, frontmatter: evo.fm, body: evo.body, raw: "" },
          step.if_match,
        );
      }
      const suffix = targetId !== primaryId ? `@${targetId}` : "";
      // Per-op state recomputed each step so claim-then-patch works — on
      // EVERY target (discipline invariant; threat model T1).
      const current: AtelierPiece = {
        path: evo.path,
        frontmatter: evo.fm,
        body: evo.body,
        raw: "",
      };
      let fm = evo.fm;
      const body = evo.body;
      if (step.op === "claim") {
        assertCanAct(actor, current, "claim_self");
        // Per-op state precondition (S1): bundles must be SAFE compositions —
        // a claim never lands on a piece the same bundle just closed.
        if (fm.status !== "Open") {
          throw new GateError(
            "invalid_piece",
            `claim op requires an Open piece (current: Closed/${fm.close_reason}) — reopen via unsatisfactory first, or create a new piece inspired_by this one`,
            400,
          );
        }
        const team = this.findTeam(fm.team);
        assertCanClaimWork(
          actor,
          fm,
          team ? parseMembers(team.body.links) : undefined,
        );
        if (!step.due_date) {
          throw new GateError("invalid_due_date", "claim op requires due_date");
        }
        // Ruling 4: a claim sets a forward-looking due date; an unchanged
        // echo of the piece's existing value is not a new past date.
        if (step.due_date !== fm.due_date) assertDueDateNotPast(step.due_date);
        fm = this.recordEvent(
          {
            ...fm,
            rodit_id: this.stableRoditId(fm),
            owner: actor,
            due_date: step.due_date,
          },
          "claim",
          actor,
          { fm: { ...fm }, body: { ...body } },
        );
        evo.claimed = true;
        applied.push(`claim${suffix}`);
      } else if (step.op === "patch") {
        const f = batchOpFields(step);
        const beneficiaryOnlyUnowned =
          !fm.owner &&
          f.beneficiary !== undefined &&
          f.owner === undefined &&
          f.due_date === undefined &&
          f.time === undefined &&
          f.scope === undefined &&
          f.team === undefined &&
          f.approved_by === undefined &&
          f.inspired_by === undefined &&
          f.summary === undefined &&
          f.successCriteria === undefined &&
          f.notes === undefined &&
          f.links === undefined;
        if (beneficiaryOnlyUnowned) {
          if (fm.status !== "Open") {
            throw new GateError(
              "invalid_piece",
              `beneficiary on unowned pieces requires Open (current: Closed/${fm.close_reason})`,
              400,
            );
          }
          const team = this.findTeam(fm.team);
          const members = team ? parseMembers(team.body.links) : undefined;
          const allow =
            fm.team === AtelierService.SYSTEM_TEAM_ID || members === undefined
              ? [actor]
              : members;
          assertCanAct(actor, current, "edit_beneficiary_unowned", allow);
        } else {
          this.assertCanEditPiece(actor, current, f);
        }
        this.assertOwnerPrincipal(f.owner);
        const nextApproved =
          f.approved_by !== undefined
            ? f.approved_by === ""
              ? null
              : f.approved_by
            : fm.approved_by;
        if (f.approved_by !== undefined) {
          assertApprovedByActor(actor, nextApproved);
          if (nextApproved) this.assertActors(nextApproved);
        }
        const nextOwner = f.owner !== undefined ? f.owner : fm.owner;
        // Release clears only a beneficiary that names the former owner
        // (their nickname / id); third-party Success recipients are kept.
        let nextBeneficiary =
          f.beneficiary !== undefined ? f.beneficiary : fm.beneficiary;
        if (
          f.beneficiary === undefined &&
          fm.owner &&
          !nextOwner &&
          beneficiaryNamesActor(fm.beneficiary, fm.owner, this.opts.auth)
        ) {
          nextBeneficiary = "";
        }
        fm = this.recordEvent(
          {
            ...fm,
            rodit_id: this.stableRoditId(fm),
            owner: nextOwner,
            beneficiary: nextBeneficiary,
            team: f.team !== undefined ? f.team : fm.team,
            due_date:
              f.due_date !== undefined
                ? normalizeDueDateInput(f.due_date)
                : fm.due_date,
            time: f.time !== undefined ? normalizeTimeInput(f.time) : fm.time,
            scope:
              f.scope !== undefined ? normalizeScopeInput(f.scope) : fm.scope,
            approved_by: nextApproved,
            inspired_by:
              f.inspired_by !== undefined ? f.inspired_by : fm.inspired_by,
          },
          "patch",
          actor,
          { fm: { ...fm }, body: { ...body } },
        );
        if (f.team !== undefined && f.team !== evo.origFm.team) {
          this.assertTeamExists(fm.team);
        }
        // Owner takeover via patch: incoming owner must be a team member
        // (same rule as claim; team-id owners and the system team exempt).
        if (
          fm.owner &&
          fm.owner !== evo.origFm.owner &&
          !this.findTeam(fm.owner)
        ) {
          const team = this.findTeam(fm.team);
          assertCanClaimWork(
            fm.owner,
            fm,
            team ? parseMembers(team.body.links) : undefined,
          );
        }
        assertEmptyWipeGuard(
          confirmEmpty || f.confirm_empty === true,
          f.notes,
          f.summary,
          body.notes,
          body.summary,
        );
        evo.body = {
          summary: f.summary ?? body.summary,
          successCriteria: f.successCriteria ?? body.successCriteria,
          notes: f.notes ?? body.notes,
          links: f.links ?? body.links,
        };
        applied.push(`patch${suffix}`);
      } else if (step.op === "event") {
        const eventType = String(step.type || "");
        assertFireableEventType(eventType as FireableEventType);
        if (eventType === "unsatisfactory") {
          const beneficiaryActor = resolveBeneficiaryActor(
            fm.beneficiary,
            this.opts.auth,
          );
          // 4.0.1: owning-team members may challenge Closed records.
          const team = this.findTeam(fm.team);
          const members = team ? parseMembers(team.body.links) : [];
          assertCanAct(
            actor,
            current,
            "event_unsatisfactory",
            beneficiaryActor ? [beneficiaryActor, ...members] : members,
            fm.team === "atelier",
          );
        } else {
          this.assertCanFireOwnerEvent(actor, current, eventType);
        }
        assertWorkEventTransition(eventType as FireableEventType, fm);
        fm = { ...fm, rodit_id: this.stableRoditId(fm) };
        const ev: AtelierEvent = {
          at: now(),
          by: actor,
          type: eventType as AtelierEvent["type"],
        };
        if (eventType === "complete") {
          fm.status = "Closed";
          fm.close_reason = "Success";
          evo.completed = true;
        } else if (eventType === "abandon") {
          fm.status = "Closed";
          fm.close_reason = "Abandoned";
        } else if (eventType === "communicate") {
          fm.status = "Closed";
          fm.close_reason = "Authoritative";
          if (!fm.due_date) fm.due_date = AUTHORITATIVE_DUE_DATE;
          evo.completed = true;
        } else if (eventType === "unsatisfactory") {
          fm.status = "Open";
          fm.close_reason = null;
        } else if (eventType === "duplicate") {
          const duplicateOf = step.duplicate_of || fm.duplicate_of || "";
          if (!duplicateOf) {
            throw new GateError(
              "duplicate_of_required",
              "duplicate requires duplicate_of id",
            );
          }
          step.duplicate_of = duplicateOf;
          // Reciprocal link on the TARGET — resolved from EVOLVING state so
          // a bundle that already touched the target folds the link into the
          // same final render (never a second change for the same path).
          const tEvo = ensureDoc(duplicateOf);
          const tDoc: AtelierPiece = {
            path: tEvo.path,
            frontmatter: tEvo.fm,
            body: tEvo.body,
            raw: "",
          };
          if (this.reciprocalAppend(actor, tDoc)) {
            const merged = parsePiece(
              tEvo.path,
              appendReciprocalLink(tDoc, "duplicated_by", fm.id),
            );
            tEvo.fm = merged.frontmatter;
            tEvo.body = merged.body;
          }
          fm.status = "Closed";
          fm.close_reason = "Duplicated";
          fm.duplicate_of = duplicateOf;
          ev.duplicate_of = duplicateOf;
        }
        fm = { ...fm, events: [...fm.events, ev] };
        applied.push(`event:${eventType}${suffix}`);
      } else {
        throw new GateError("invalid_piece", `unknown op: ${String(step.op)}`);
      }
      evo.fm = fm;
      if (evo.fm.kind === "work") {
        assertWorkRequiredFields(evo.fm);
        assertAntiZombie(evo.fm);
      } else {
        assertAntiZombie(evo.fm);
      }
    }

    return { applied };
  }

  /**
   * Seed the evolving multi-doc state from a create's changes (the new piece
   * plus any peer-card replacement and inspired-parent reciprocal) — later
   * ops targeting those docs evolve the same state; each doc renders ONCE.
   */
  private seedBatchState(
    changes: { path: string; content: string }[],
    createdId: string,
  ): Map<string, BatchDoc> {
    const state = new Map<string, BatchDoc>();
    for (const ch of changes) {
      const parsed = parsePiece(ch.path, ch.content);
      const pid = parsed.frontmatter.id;
      if (state.has(pid)) continue;
      state.set(pid, {
        path: ch.path,
        fm: parsed.frontmatter,
        body: parsed.body,
        origFm: parsed.frontmatter,
        created: pid === createdId,
        claimed: false,
        completed: false,
      });
    }
    return state;
  }

  /**
   * Post-commit watch side effects for EVERY touched doc (multi-piece):
   * takeover/claim/assignment subscriptions, beneficiary watch sync,
   * completion subscribe, Closed pruning. Deterministic consequences of the
   * signed ops — never signed content themselves (authorship, not receipt).
   */
  private runBatchSideEffects(
    actor: string,
    state: Map<string, BatchDoc>,
  ): void {
    for (const [pieceId, evo] of state) {
      const prevOwner = evo.origFm.owner;
      const newOwner = evo.fm.owner;
      // I1 matrix: takeover via bundle — the FORMER owner keeps the thread.
      if (
        prevOwner &&
        prevOwner !== actor &&
        !this.findTeam(prevOwner) &&
        (newOwner === actor || newOwner !== prevOwner)
      ) {
        this.autoSubscribeBeneficiary(pieceId, prevOwner);
      }
      // I1 matrix: the claimer + the transfer recipient subscribe (idempotent).
      if (evo.claimed) {
        this.autoSubscribeBeneficiary(pieceId, actor);
      }
      if (newOwner && newOwner !== prevOwner && !this.findTeam(newOwner)) {
        this.autoSubscribeBeneficiary(pieceId, newOwner);
      }
      this.syncBeneficiaryWatches(
        pieceId,
        evo.origFm.beneficiary,
        evo.fm.beneficiary,
      );
      if (evo.completed) {
        this.autoSubscribeBeneficiary(pieceId, evo.fm.beneficiary);
      }
      if (evo.fm.status === "Closed") {
        this.pruneClosedPieceFromWatches(pieceId);
      }
    }
  }

  requireBaseSha(baseSha: string | undefined): string {
    const sha = baseSha ?? "";
    if (this.opts.requireBaseSha && !sha) {
      throw new GateError(
        "cas_required",
        "expected version (base_sha) is required — GET /v1/tip for the latest version and send it back; the write is rejected if anyone changed anything since you looked",
        400,
      );
    }
    // Type validation (fruit-femur-flag refinement): the CAS cursor is a git
    // sha STRING. A number (or other non-string/non-sha value) used to fall
    // through to the CAS check and produce a misleading 409 "you expected
    // 12345, latest is ..." — sending clients into a retry loop for what is
    // a request-shape error. Reject at the shape boundary instead.
    if (sha && (typeof sha !== "string" || !/^[0-9a-f]{7,40}$/.test(sha))) {
      throw new GateError(
        "invalid_field",
        `base_sha / expected_version must be a sha string (7..40 hex chars, from GET /v1/tip); got ${typeof sha} ${JSON.stringify(sha)}`,
        400,
      );
    }
    return sha;
  }

  listAll(): AtelierPiece[] {
    return this.ensureInventory().docs;
  }

  /** List with optional filters, sort, and limit/offset (default: due_date asc). */
  list(query: ListPiecesQuery = {}): AtelierPiece[] {
    return this.listPage(query).pieces;
  }

  /** Filtered page with total/truncated for catalog growth. */
  listPage(query: ListPiecesQuery = {}): ListPiecesPage {
    return listPiecesPage(this.ensureInventory().docs, query);
  }

  get(id: string): AtelierPiece {
    // Control characters (null bytes) in ids are never valid — reject loudly
    // with 400 instead of letting router decoding silently transform the
    // request shape (round finding: %00 ids were stripped by the router and
    // served as a DIFFERENT request than the caller sent).
    if (id && hasControlChars(id)) {
      throw new GateError(
        "invalid_piece",
        `invalid piece id (control characters): ${JSON.stringify(id)}`,
        400,
      );
    }
    const doc = this.ensureInventory().byId.get(id);
    if (!doc) throw new GateError("not_found", `piece ${id} not found`, 404);
    return doc;
  }

  /**
   * Historical read: the piece as of a specific commit (readers were
   * tip-blind — "read at tip X" actually read the worktree's current state).
   * Returns null when the piece did not exist at that commit.
   */
  getAt(id: string, sha: string): { doc: AtelierPiece; at: string } | null {
    if (!/^[0-9a-f]{7,40}$/.test(sha)) {
      throw new GateError("invalid_piece", `bad sha: ${sha}`, 400);
    }
    const current = this.get(id); // resolves id -> path (throws 404 if never existed)
    const raw = this.store.showFile(sha, current.path);
    if (raw === null) return null;
    return { doc: parsePiece(current.path, raw), at: sha };
  }

  /** Unified diff of a piece between two commits (both must resolve). */
  diff(id: string, from: string, to: string): { path: string; diff: string } {
    for (const sha of [from, to]) {
      if (!/^[0-9a-f]{7,40}$/.test(sha)) {
        throw new GateError("invalid_piece", `bad sha: ${sha}`, 400);
      }
    }
    const current = this.get(id);
    // Same-rev diff is a valid (empty) answer — friendlier for diff-driven UIs.
    if (from === to) {
      return { path: current.path, diff: "" };
    }
    const diff = this.store.diffPaths(from, to, current.path);
    if (!diff) {
      throw new GateError(
        "not_found",
        `no change to ${current.path} between ${from} and ${to}`,
        404,
      );
    }
    return { path: current.path, diff };
  }

  /**
   * N1: is this piece unclaimable for this actor (team-scoped claiming)?
   * Listed on rows so agents skip gated pieces without burning a CAS cycle.
   */
  isTeamGated(
    actor: string,
    fm: Frontmatter,
    members: Map<string, string[]>,
  ): boolean {
    if (fm.kind !== "work" || !fm.team) return false;
    if (fm.team === SYSTEM_TEAM_ID) return false;
    if (fm.owner === actor) return false;
    const roster = members.get(fm.team);
    if (roster === undefined) return false; // bootstrap: no team piece
    return !roster.includes(actor);
  }

  /** team id -> member roster (from tip inventory). */
  memberIndex(): Map<string, string[]> {
    return this.ensureInventory().members;
  }

  /**
   * N2: claims that ended without a following patch — custody churn, not
   * work starts. Complements the stale-claims view.
   */
  custodyOnly(fm: Frontmatter): boolean {
    // handover = a claim that transferred an owned piece — claim-class.
    const isClaimish = (t: string) => t === "claim" || t === "handover";
    const claims = fm.events.filter((e) => isClaimish(e.type)).length;
    if (claims < 2) return false;
    const lastClaim = [...fm.events].reverse().find((e) => isClaimish(e.type));
    const lastPatch = [...fm.events].reverse().find((e) => e.type === "patch");
    if (!lastClaim) return false;
    return !lastPatch || lastPatch.at < lastClaim.at;
  }

  /**
   * Piece warnings for list/get. `stale_claim` uses frontmatter events only
   * (no per-row git log) so concurrent list traffic stays memory-bound.
   */
  pieceWarnings(doc: AtelierPiece): string[] {
    return [
      ...closedEditWarning(doc.frontmatter),
      ...overdueWarning(doc.frontmatter),
      ...peerCardIdMismatchWarning(doc.frontmatter),
      ...staleClaimWarning(doc.frontmatter, []),
    ];
  }

  /**
   * Latest commit sha touching a piece — its content revision. Clients echo
   * it as `if_match` on mutations for strict compare-and-set on content.
   */
  rev(idOrPath: string): string | null {
    let path = idOrPath;
    if (!idOrPath.includes("/") && !idOrPath.endsWith(".md")) {
      try {
        path = this.get(idOrPath).path;
      } catch {
        return null;
      }
    }
    return this.revOfPath(path);
  }

  /** Content revision for a known path (avoids re-resolving id). */
  revOfPath(relPath: string): string | null {
    const cached = this.pathRev.get(relPath);
    if (cached) return cached;
    const sha = this.store.pathHistory(relPath, 1)[0]?.sha ?? null;
    if (sha) this.pathRev.set(relPath, sha);
    return sha;
  }

  /**
   * Content precondition: reject the mutation when the piece changed since
   * the client read it, even when the CAS tip matches (the lost-update
   * clobber class — stale content committing over newer fields).
   */
  private checkContentFreshness(
    doc: AtelierPiece,
    if_match: string | undefined,
  ): void {
    if (!if_match) return;
    const rev = this.revOfPath(doc.path) ?? "";
    if (rev !== if_match) {
      throw new GateError(
        "stale_content",
        `if_match ${if_match} != current piece revision ${rev} — re-read the piece (GET /v1/pieces/${doc.frontmatter.id}) and reapply`,
        409,
      );
    }
  }

  /**
   * Record a claim/patch in events[] (bounded tail — create is kept) so
   * piece READS carry the ownership/edit trail. Before this, claims lived
   * only in the commit log, so reads looked like they dropped events.
   * I1: an entry that CHANGES the owner is recorded as `handover` — the
   * status story shows transfers without archaeology.
   */
  private recordEvent(
    fm: Frontmatter,
    type: "claim" | "patch",
    actor: string,
    prev?: { fm: Frontmatter; body: PieceBody } | null,
  ): Frontmatter {
    const ev: AtelierEvent = {
      at: new Date().toISOString(),
      by: actor,
      type:
        (type === "claim" || type === "patch") &&
        prev &&
        prev.fm.owner !== "" &&
        fm.owner !== "" &&
        fm.owner !== prev.fm.owner
          ? "handover"
          : type,
      ...(prev
        ? {
            changed_fields: diffChangedFields(prev.fm, fm, prev.body, null),
          }
        : {}),
    };
    let events = [...fm.events, ev];
    if (events.length > 100) {
      events = [events[0], ...events.slice(events.length - 99)];
    }
    return { ...fm, events };
  }

  /**
   * Subscribe a resolvable actor id or beneficiary nickname to feed watches
   * (unless muted). Also used for I1 owner/claimer auto-subscribe (exact ids).
   */
  private autoSubscribeBeneficiary(pieceId: string, text: string): void {
    const watches = this.opts.watches;
    if (!watches) return;
    const beneficiaryActor = resolveBeneficiaryActor(text, this.opts.auth);
    if (!beneficiaryActor) return;
    watches.addPieceWatchSync(beneficiaryActor, pieceId);
  }

  /** On beneficiary register/change: subscribe next, unsubscribe previous. */
  private syncBeneficiaryWatches(
    pieceId: string,
    prev: string,
    next: string,
  ): void {
    const watches = this.opts.watches;
    if (!watches) return;
    const prevActor = resolveBeneficiaryActor(prev, this.opts.auth);
    const nextActor = resolveBeneficiaryActor(next, this.opts.auth);
    if (prevActor && prevActor !== nextActor) {
      watches.removePieceWatchSync(prevActor, pieceId);
    }
    if (nextActor) {
      watches.addPieceWatchSync(nextActor, pieceId);
    }
  }

  /**
   * Round-trip guard: reject content that would render an unparseable
   * piece BEFORE the commit lands. A committed-but-unparseable piece is
   * skipped by listAll (404 while the file exists) and invisible to the
   * feed — a silent-loss failure class we refuse to ship (see the W73B
   * incident: a patch adding a `## ` heading inside Notes bricked a piece).
   */
  private assertRenderable(fm: Frontmatter, body: PieceBody): void {
    try {
      parsePiece("", renderPiece(fm, body));
    } catch (e) {
      throw new GateError(
        "invalid_piece",
        `content rejected before commit: ${
          e instanceof Error ? e.message : String(e)
        }`,
        400,
      );
    }
  }

  /** Docs present on disk but failing to parse — visible for repair, never silent. */
  listBroken(): { path: string; error: string }[] {
    return this.ensureInventory().broken;
  }

  history(
    idOrPath: string,
    limit = 20,
    before?: string,
  ): {
    path: string;
    events: AtelierPiece["frontmatter"]["events"];
    commits: ReturnType<RepoStore["pathHistory"]>;
  } {
    let doc: AtelierPiece | undefined;
    try {
      doc = this.get(idOrPath);
    } catch {
      doc = undefined;
    }
    const path = doc?.path ?? idOrPath;
    const commits = before
      ? this.store.pathHistoryBefore(path, before, limit)
      : this.store.pathHistory(path, limit);
    // events[] = frontmatter window at the selected tip (before → that sha;
    // omit → live tip). commits[] still paginate independently via before.
    let events = doc?.frontmatter.events ?? [];
    if (before && doc) {
      try {
        const at = this.getAt(doc.frontmatter.id, before);
        events = at?.doc.frontmatter.events ?? [];
      } catch {
        events = [];
      }
    }
    // Timeline-ready: commits carry type + changed_fields (same derivation
    // as the feed) plus cryptographic signature fields so UIs don't join
    // /attestations just to paint Signed / Signature failed.
    const bySha = new Map(
      this.store.logCommits({ maxCommits: 5000 }).map((c) => [c.sha, c]),
    );
    return {
      path,
      events,
      commits: pieceCommitHistory(this.store, path, commits).map((row) => {
        const message = bySha.get(row.sha)?.message ?? "";
        if (!message && row.attested) {
          return {
            ...row,
            attested: true,
            verified: false,
            reasons: ["commit message unavailable for verification"],
          };
        }
        return { ...row, ...signatureFieldsFromMessage(message) };
      }),
    };
  }

  view(
    name:
      | "active"
      | "backlog"
      | "planned-backlog"
      | "unplanned-backlog"
      | "overdue"
      | "overdue-planned"
      | "stale-claims"
      | "by-owner"
      | "by-team",
    filter?: string,
  ): AtelierPiece[] | Record<string, AtelierPiece[]> {
    const work = this.listAll().filter((d) => d.frontmatter.kind === "work");
    switch (name) {
      case "active":
        return sortByDueDateAsc(work.filter((d) => isActive(d.frontmatter)));
      case "backlog":
        return sortByDueDateAsc(work.filter((d) => isBacklog(d.frontmatter)));
      case "planned-backlog":
        return sortByDueDateAsc(
          work.filter((d) => isPlannedBacklog(d.frontmatter)),
        );
      case "unplanned-backlog":
        return sortByDueDateAsc(
          work.filter((d) => isUnplannedBacklog(d.frontmatter)),
        );
      case "overdue":
        return sortByDueDateAsc(work.filter((d) => isOverdue(d.frontmatter)));
      case "overdue-planned":
        return sortByDueDateAsc(
          work.filter((d) => isPlannedOverdue(d.frontmatter)),
        );
      case "stale-claims":
        return sortByDueDateAsc(
          work.filter((d) => staleClaimWarning(d.frontmatter, []).length > 0),
        );
      case "by-owner": {
        const grouped: Record<string, AtelierPiece[]> = {};
        for (const d of work) {
          const key = d.frontmatter.owner || "(unassigned)";
          const bucket = grouped[key] ?? [];
          bucket.push(d);
          grouped[key] = bucket;
        }
        for (const k of Object.keys(grouped)) {
          grouped[k] = sortByDueDateAsc(grouped[k]);
        }
        return grouped;
      }
      case "by-team": {
        if (!filter) throw new GateError("invalid_piece", "team id required");
        return sortByDueDateAsc(
          work.filter((d) => d.frontmatter.team === filter),
        );
      }
      default:
        throw new GateError("not_found", "unknown view", 404);
    }
  }

  private findTeam(teamId: string): AtelierPiece | undefined {
    return this.listAll().find(
      (d) => d.frontmatter.kind === "team" && d.frontmatter.id === teamId,
    );
  }

  /** Roster of a team piece. System team `atelier` stays owner-gated. */
  private teamPieceMembers(doc: AtelierPiece): string[] {
    if (doc.frontmatter.kind !== "team") return [];
    if (doc.frontmatter.id === SYSTEM_TEAM_ID) return [];
    return parseMembers(doc.body.links);
  }

  private repairActorSet(): Set<string> {
    if (this.opts.repairActors) return new Set(this.opts.repairActors);
    const users = this.opts.auth?.users ?? [];
    return new Set(users.includes("admin") ? ["admin"] : []);
  }

  private assertRepairActor(actor: string): void {
    if (this.repairActorSet().has(actor)) return;
    throw new GateError(
      "forbidden",
      "only repair operators may POST /v1/ops/repair (ATELIER_REPAIR_ACTORS; default admin)",
      403,
    );
  }

  private teamContentOnlyPatch(
    input: Partial<PatchWorkInput> & Partial<CreateWorkInput>,
  ): boolean {
    return (
      input.owner === undefined &&
      input.due_date === undefined &&
      input.time === undefined &&
      input.scope === undefined &&
      input.team === undefined &&
      input.approved_by === undefined &&
      input.inspired_by === undefined &&
      input.beneficiary === undefined
    );
  }

  private assertCanEditPiece(
    actor: string,
    doc: AtelierPiece,
    input: Partial<PatchWorkInput> & Partial<CreateWorkInput>,
  ): void {
    if (
      doc.frontmatter.kind === "team" &&
      actor !== doc.frontmatter.owner &&
      this.teamContentOnlyPatch(input)
    ) {
      assertCanAct(actor, doc, "edit_team_content", this.teamPieceMembers(doc));
      return;
    }
    assertCanAct(actor, doc, "edit");
  }

  private assertCanFireOwnerEvent(
    actor: string,
    doc: AtelierPiece,
    eventType: string,
  ): void {
    if (
      doc.frontmatter.kind === "team" &&
      (eventType === "complete" || eventType === "communicate")
    ) {
      assertCanAct(actor, doc, "event_team_reseal", this.teamPieceMembers(doc));
      return;
    }
    assertCanAct(actor, doc, "event_owner");
  }

  private lastTeamMarkdown(id: string): string | null {
    const rel = `teams/${id}.md`;
    const hist = this.store.pathHistory(rel, 200);
    for (const row of hist) {
      const raw = this.store.showFile(row.sha, rel);
      if (raw?.trim()) return raw;
    }
    return null;
  }

  private assertTeamExists(teamId: string): void {
    if (!teamId) {
      throw new GateError("invalid_piece", "team is required");
    }
    const teams = this.listAll().filter((d) => d.frontmatter.kind === "team");
    if (teams.length === 0 && this.opts.allowMissingTeamBootstrap) return;
    if (!this.findTeam(teamId)) {
      throw new GateError(
        "unknown_team",
        `team "${teamId}" does not exist as kind:team`,
        400,
      );
    }
  }

  private assertActors(...actors: (string | undefined | null)[]): void {
    if (!this.opts.auth) return;
    for (const a of actors) {
      if (a) assertKnownActor(this.opts.auth, a);
    }
  }

  /** Owner may be an allowlisted actor or an existing kind:team id. */
  private assertOwnerPrincipal(owner: string | undefined | null): void {
    if (!owner) return;
    if (this.findTeam(owner)) return;
    this.assertActors(owner);
  }

  /** Team owner/rodit_id must be gate, allowlisted actor, or another team id. */
  private teamPrincipalLive(principal: string | undefined | null): boolean {
    if (!principal) return false;
    if (this.findTeam(principal)) return true;
    return isKnownActor(this.opts.auth, principal);
  }

  private repairOrphanedTeamOwner(fm: Frontmatter): {
    fm: Frontmatter;
    repaired: boolean;
  } {
    const fallback = AtelierService.SYSTEM_TEAM_ID;
    const ownerLive = this.teamPrincipalLive(fm.owner);
    const roditLive = this.teamPrincipalLive(fm.rodit_id);
    if (ownerLive && roditLive) return { fm, repaired: false };
    return {
      fm: {
        ...fm,
        owner: ownerLive ? fm.owner : fallback,
        rodit_id: roditLive ? fm.rodit_id : fallback,
        beneficiary: fm.beneficiary || fallback,
      },
      repaired: true,
    };
  }

  /** Immutable rodit_id: keep existing, else backfill from owner / create event. */
  private stableRoditId(fm: Frontmatter): string {
    if (fm.rodit_id) return fm.rodit_id;
    if (fm.owner) return fm.owner;
    const created = fm.events.find((e) => e.type === "create");
    return created?.by || "";
  }

  /**
   * Replay a prior successful response for the same Idempotency-Key, or throw
   * idempotency_conflict when the key was used with a different request body.
   * Legacy records without request_hash still replay (pre-1.9.4).
   */
  private idempotencyReplay<T>(
    actor: string,
    key: string | undefined,
    request: unknown,
  ): T | undefined {
    if (!key) return undefined;
    const cached = this.idempotency.get(actor, key);
    if (!cached) return undefined;
    const hash = idempotencyRequestHash(request);
    if (cached.request_hash && cached.request_hash !== hash) {
      throw new GateError(
        "idempotency_conflict",
        "Idempotency-Key was already used with a different request body — use a new key for a new mutation, or resend the original body to replay the cached result",
        409,
      );
    }
    return cached.body as T;
  }

  private idempotencySet(
    actor: string,
    key: string | undefined,
    tip: string,
    body: unknown,
    request?: unknown,
  ): void {
    this.idempotency.set(
      actor,
      key,
      tip,
      body,
      request !== undefined ? idempotencyRequestHash(request) : undefined,
    );
  }

  createWork(
    actor: string,
    input: CreateWorkInput,
  ): {
    doc: AtelierPiece;
    sha: string;
    warnings: string[];
    dup_scan?: { considered: number; norm: string };
  } {
    const idemRequest = idempotencyFingerprint(input);
    const cached = this.idempotencyReplay<
      ReturnType<AtelierService["createWork"]>
    >(actor, input.idempotency_key, idemRequest);
    if (cached) return cached;

    const base_sha = this.requireBaseSha(input.base_sha);
    // Phase 2: create validated inside the single critical section.
    const { sha, result } = this.commitViaLock(base_sha, actor, () => {
      const built = this.buildNewWork(actor, input);
      const trailer = this.filesignTrailer(
        actor,
        input.filesign,
        input.signingRequest,
        base_sha,
        input.signingRoditId,
        { op: "create_work" },
      );
      return {
        changes: built.changes,
        message: `create work ${built.fm.id}`,
        trailer,
        result: { built },
      };
    });
    const built = result.built;

    const doc = parsePiece(
      built.changes[0].path,
      this.readRequired(built.changes[0].path),
    );
    const result2 = {
      doc,
      sha,
      warnings: [
        ...overdueWarning(doc.frontmatter),
        // S2: match against the PRE-WRITE list — the fresh list contains the
        // new piece itself, making the warning self-referential.
        ...duplicateCreateWarnings(
          built.existing,
          built.fm.team,
          built.body.summary,
        ),
      ],
      // S2 diagnostic: what the matcher saw (considered = same-team Open
      // count at scan time; norm = the normalized summary compared).
      dup_scan: {
        considered: built.existing.filter(
          (d) =>
            d.frontmatter.kind === "work" &&
            d.frontmatter.status === "Open" &&
            d.frontmatter.team === built.fm.team,
        ).length,
        norm: normalizeSummaryForMatch(built.body.summary),
      },
    };
    this.syncBeneficiaryWatches(
      doc.frontmatter.id,
      "",
      doc.frontmatter.beneficiary,
    );
    if (built.replacedPeerCardId) {
      this.pruneClosedPieceFromWatches(built.replacedPeerCardId);
    }
    this.idempotencySet(
      actor,
      input.idempotency_key,
      sha,
      result2,
      idemRequest,
    );
    return result2;
  }

  /** Drop Closed piece id from all actors' pieces[] watches (best-effort). */
  private pruneClosedPieceFromWatches(pieceId: string): void {
    const watches = this.opts.watches;
    if (!watches) return;
    try {
      watches.removePieceFromAllActorsSync(pieceId);
    } catch (e) {
      logger.warn("auto-prune watches on Close failed", {
        component: "feed",
        operation: "watches.pruneClosed",
        sourceId: "service",
        result: "failure",
        pieceId,
        resultText: e instanceof Error ? e.message : String(e),
      });
    }
  }

  /** createWork core without the commit — batch reuses it to create + mutate in ONE commit. */
  private buildNewWork(
    actor: string,
    input: Omit<CreateWorkInput, "base_sha">,
  ): {
    fm: Frontmatter;
    body: PieceBody;
    changes: { path: string; content: string }[];
    existing: AtelierPiece[];
    replacedPeerCardId?: string;
  } {
    const beneficiary =
      typeof input.beneficiary === "string" ? input.beneficiary.trim() : "";
    // Zero-ceremony default: simple work needs no team setup — land on the
    // membership-exempt system team unless a concrete team is given.
    const team =
      typeof input.team === "string" && input.team.trim()
        ? input.team.trim()
        : AtelierService.SYSTEM_TEAM_ID;
    const summary =
      typeof input.summary === "string" ? input.summary.trim() : "";
    const successCriteria =
      typeof input.successCriteria === "string"
        ? input.successCriteria.trim()
        : "";
    if (!beneficiary || !summary || !successCriteria) {
      const missing = [
        ...(beneficiary ? [] : ["beneficiary"]),
        ...(summary ? [] : ["summary"]),
        ...(successCriteria ? [] : ["success_criteria (or successCriteria)"]),
      ];
      throw new GateError(
        "invalid_piece",
        `missing required field(s): ${missing.join(", ")}`,
        400,
      );
    }

    if (input.links !== undefined && typeof input.links !== "string") {
      throw new GateError(
        "invalid_field",
        "links must be a string (markdown Links section body)",
        400,
      );
    }

    // `beneficiary` is a freeform nickname — not an allowlisted actor.
    this.assertActors(actor, input.owner);
    this.assertTeamExists(team);

    const existing = this.listAll();
    const taken = existing.map((d) => d.frontmatter.id);
    const peerCard = input.peer_card === true || Boolean(input.id);
    const replacePeerCard = input.replace_peer_card === true;
    let priorPeerCard: AtelierPiece | undefined;
    let id: string;
    if (peerCard) {
      const openCard = existing.find((d) => isOpenPeerCardForActor(d, actor));
      if (openCard) {
        if (!replacePeerCard) {
          throw new GateError(
            "invalid_piece",
            `you already have an Open peer-card (${openCard.frontmatter.id}) — PATCH it instead of creating another, or pass replace_peer_card: true`,
            409,
          );
        }
        priorPeerCard = openCard;
      } else if (replacePeerCard) {
        throw new GateError(
          "invalid_piece",
          "replace_peer_card requires an existing Open peer-card for this actor",
          400,
        );
      }
      if (input.id) {
        const want = input.id.trim();
        if (!isActorPrefixedId(want, actor)) {
          throw new GateError(
            "invalid_field",
            `peer-card id must be {actor}-{word}-{word} with actor=${actor} (got ${JSON.stringify(want)})`,
            400,
          );
        }
        if (taken.includes(want)) {
          throw new GateError(
            "invalid_piece",
            `piece id ${want} already exists`,
            409,
          );
        }
        id = want;
      } else {
        id = newActorPrefixedId(actor, taken);
      }
    } else if (input.id) {
      throw new GateError(
        "invalid_field",
        "explicit id is only allowed for peer-cards (set peer_card: true or use {actor}-{word}-{word})",
        400,
      );
    } else {
      id = newDocId(taken);
    }
    // S2: `existing` is the PRE-WRITE list — createWork's duplicate warning
    // needs it (the fresh list contains the new piece itself).
    // Peer-cards are self-owned (arms push resolve for this actor).
    const owner = peerCard ? actor : (input.owner ?? "");
    if (owner && owner !== actor) {
      throw new GateError(
        "forbidden",
        "on create, owner must be empty or self",
        403,
      );
    }
    const now = new Date().toISOString();
    // Ruling 4: due dates may not be born in the past.
    assertDueDateNotPast(input.due_date);
    const fm: Frontmatter = {
      id,
      kind: "work",
      status: "Open",
      close_reason: null,
      rodit_id: actor,
      owner,
      beneficiary,
      team,
      due_date: normalizeDueDateInput(input.due_date),
      time: normalizeTimeInput(input.time),
      scope: normalizeScopeInput(input.scope),
      approved_by: null,
      inspired_by: input.inspired_by ?? null,
      duplicate_of: null,
      peer_card: peerCard,
      events: [{ at: now, by: actor, type: "create" }],
    };
    assertWorkRequiredFields(fm);
    assertAntiZombie(fm);
    if (fm.inspired_by) this.get(fm.inspired_by);

    let links = input.links ?? "";
    if (peerCard) {
      // Compulsory schema field; empty URL → passport webhook_url fallback.
      if (!/(?:^|\n)-\s*webhook\s*:/im.test(links)) {
        links = links.trim() ? `${links.trim()}\n- webhook:` : "- webhook:";
      }
      const webhook = parseWebhookLink(links);
      if (webhook && !isAllowedPushUrl(webhook)) {
        throw new GateError(
          "invalid_piece",
          "peer-card - webhook: must be an https URL (loopback http excepted)",
          400,
        );
      }
    }

    const body: PieceBody = {
      summary,
      successCriteria,
      notes: input.notes ?? "",
      links,
    };
    this.assertRenderable(fm, body);

    const path = pathFor("work", id);
    const rendered = renderPiece(fm, body);
    const changes: { path: string; content: string }[] = [
      { path, content: rendered },
    ];

    if (priorPeerCard) {
      const closedAt = now;
      const priorFm: Frontmatter = {
        ...priorPeerCard.frontmatter,
        status: "Closed",
        close_reason: "Abandoned",
        events: [
          ...priorPeerCard.frontmatter.events,
          { at: closedAt, by: actor, type: "abandon" },
        ],
      };
      assertAntiZombie(priorFm);
      this.assertRenderable(priorFm, priorPeerCard.body);
      changes.push({
        path: priorPeerCard.path,
        content: renderPiece(priorFm, priorPeerCard.body),
      });
    }

    if (fm.inspired_by) {
      const parent = this.get(fm.inspired_by);
      if (this.reciprocalAppend(actor, parent)) {
        changes.push({
          path: parent.path,
          content: appendReciprocalLink(parent, "inspired", id),
        });
      }
    }

    return {
      fm,
      body,
      changes,
      existing,
      replacedPeerCardId: priorPeerCard?.frontmatter.id,
    };
  }

  createTeam(
    actor: string,
    input: {
      name: string;
      owner?: string;
      beneficiary: string;
      summary: string;
      successCriteria: string;
      base_sha: string;
      idempotency_key?: string;
      filesign?: unknown;
      signingRequest?: string;
      signingRoditId?: string;
    },
  ): { doc: AtelierPiece; sha: string } {
    const idemRequest = idempotencyFingerprint(input);
    const cached = this.idempotencyReplay<
      ReturnType<AtelierService["createTeam"]>
    >(actor, input.idempotency_key, idemRequest);
    if (cached) return cached;

    const name = typeof input.name === "string" ? input.name.trim() : "";
    const beneficiary =
      typeof input.beneficiary === "string" ? input.beneficiary.trim() : "";
    const summary =
      typeof input.summary === "string" ? input.summary.trim() : "";
    const successCriteria =
      typeof input.successCriteria === "string"
        ? input.successCriteria.trim()
        : "";
    if (!name) {
      throw new GateError("invalid_piece", "name is required", 400);
    }
    if (!beneficiary) {
      throw new GateError("invalid_piece", "beneficiary is required", 400);
    }
    if (!successCriteria) {
      throw new GateError("invalid_piece", "success_criteria is required", 400);
    }

    const base_sha = this.requireBaseSha(input.base_sha);
    this.store.syncAndCheck(base_sha);
    // `beneficiary` is a freeform nickname — not an allowlisted actor.
    this.assertActors(actor, input.owner);

    const id = newDocId(this.listAll().map((d) => d.frontmatter.id));
    const owner = input.owner ?? actor;
    this.assertActors(owner);
    const fm: Frontmatter = {
      id,
      kind: "team",
      status: "Closed",
      close_reason: "Authoritative",
      rodit_id: actor,
      owner,
      beneficiary,
      team: id,
      due_date: AUTHORITATIVE_DUE_DATE,
      time: null,
      scope: null,
      approved_by: null,
      inspired_by: null,
      duplicate_of: null,
      peer_card: false,
      events: [{ at: new Date().toISOString(), by: actor, type: "create" }],
    };
    const body: PieceBody = {
      summary: summary || name,
      successCriteria,
      notes: "",
      links: memberLine(actor),
    };
    assertAntiZombie(fm);
    this.assertRenderable(fm, body);
    const path = pathFor("team", id);
    const raw = renderPiece(fm, body);
    const trailer = this.filesignTrailer(
      actor,
      input.filesign,
      input.signingRequest,
      base_sha,
      input.signingRoditId,
      { op: "create_team" },
    );
    const sha = this.commitChanges(
      [{ path, content: raw }],
      `create team ${id}`,
      actor,
      base_sha,
      trailer,
    );
    const result = {
      doc: parsePiece(path, this.readRequired(path)),
      sha,
    };
    this.idempotencySet(actor, input.idempotency_key, sha, result, idemRequest);
    return result;
  }

  joinTeam(
    actor: string,
    id: string,
    base_sha: string,
  ): { doc: AtelierPiece; sha: string } {
    const sha = this.requireBaseSha(base_sha);
    this.assertActors(actor);
    // Phase 2: read + validate + commit inside the single critical section.
    const { sha: nextSha, result } = this.commitViaLock(sha, actor, () => {
      const doc = this.get(id);
      if (doc.frontmatter.kind !== "team") {
        throw new GateError("invalid_piece", "only team pieces can be joined");
      }
      if (hasMember(doc.body.links, actor)) {
        return { changes: [], message: "", result: { noop: true, doc } };
      }
      const raw = appendMember(doc, actor);
      return {
        changes: [{ path: doc.path, content: raw }],
        message: `join team ${id} as ${actor}`,
        result: { noop: false, doc },
      };
    });
    const doc = result.doc;
    if (result.noop) {
      return { doc, sha: this.tip() };
    }
    return {
      doc: parsePiece(doc.path, this.readRequired(doc.path)),
      sha: nextSha,
    };
  }

  claim(
    actor: string,
    id: string,
    due_date: string,
    base_sha: string,
    signing?: { filesign?: unknown; request?: string; signingRoditId?: string },
    if_match?: string,
  ): { doc: AtelierPiece; sha: string; warnings: string[] } {
    const sha = this.requireBaseSha(base_sha);
    this.assertActors(actor);
    // Phase 2: read + validate inside the single critical section.
    const { sha: outSha, result } = this.commitViaLock(sha, actor, () => {
      const doc = this.get(id);
      if (doc.frontmatter.kind !== "work") {
        throw new GateError(
          "invalid_piece",
          "only work pieces are claimed this way",
        );
      }
      assertCanAct(actor, doc, "claim_self");
      const team = this.findTeam(doc.frontmatter.team);
      assertCanClaimWork(
        actor,
        doc.frontmatter,
        team ? parseMembers(team.body.links) : undefined,
      );
      // Per-op state precondition (S1): claims are custody transfers of OPEN
      // work — a Closed piece is sealed; reopen it (unsatisfactory) instead.
      if (doc.frontmatter.status !== "Open") {
        throw new GateError(
          "invalid_piece",
          `claim requires an Open piece (current: Closed/${doc.frontmatter.close_reason}) — reopen via unsatisfactory first, or create a new piece inspired_by this one`,
          400,
        );
      }
      this.checkContentFreshness(doc, if_match);
      // Ruling 4: a claim sets a forward-looking due date — but keeping the
      // piece's existing value (echo, e.g. the PATCH-takeover path reusing
      // claim()) is not setting a new past date.
      if (due_date !== doc.frontmatter.due_date) assertDueDateNotPast(due_date);
      const fm = this.recordEvent(
        {
          ...doc.frontmatter,
          rodit_id: this.stableRoditId(doc.frontmatter),
          owner: actor,
          due_date,
        },
        "claim",
        actor,
        { fm: doc.frontmatter, body: doc.body },
      );
      assertAntiZombie(fm);
      const trailer = this.filesignTrailer(
        actor,
        signing?.filesign,
        signing?.request,
        sha,
        signing?.signingRoditId,
        { op: "claim" },
      );
      return {
        changes: [{ path: doc.path, content: renderPiece(fm, doc.body) }],
        message: `claim ${id}`,
        trailer,
        result: { doc },
      };
    });
    const doc = result.doc;
    const updatedDoc = parsePiece(doc.path, this.readRequired(doc.path));
    const claimResult = {
      doc: updatedDoc,
      sha: outSha,
      warnings: this.pieceWarnings(updatedDoc),
    };
    // I1 matrix: the FORMER owner keeps seeing the piece they lost —
    // takeover notification is guaranteed, not accidental.
    const prevOwner = doc.frontmatter.owner;
    if (prevOwner && prevOwner !== actor && !this.findTeam(prevOwner)) {
      this.autoSubscribeBeneficiary(id, prevOwner);
    }
    // I1 matrix: "assigned to himself" — the claimer subscribes to the
    // piece they now own (the own-pieces watch).
    this.autoSubscribeBeneficiary(id, actor);
    return claimResult;
  }

  patch(
    actor: string,
    input: PatchWorkInput,
  ): { doc: AtelierPiece; sha: string; warnings: string[] } {
    const idemRequest = idempotencyFingerprint(input);
    const cached = this.idempotencyReplay<ReturnType<AtelierService["patch"]>>(
      actor,
      input.idempotency_key,
      idemRequest,
    );
    if (cached) return cached;

    const base_sha = this.requireBaseSha(input.base_sha);
    this.assertActors(actor);
    // Nickname `beneficiary` is not allowlisted; owner may be actor or team id.
    this.assertOwnerPrincipal(input.owner);
    if (input.links !== undefined && typeof input.links !== "string") {
      throw new GateError(
        "invalid_field",
        "links must be a string (markdown Links section body)",
        400,
      );
    }

    // Takeover delegation — decided on INPUT ONLY (exactly as before), and
    // OUTSIDE the critical section: the delegation runs its own claim
    // critical section (the store lock is not reentrant, and a claim must
    // never nest inside a patch's lock).
    {
      const onlyOwnerAndDue =
        input.owner === actor &&
        input.due_date &&
        input.beneficiary === undefined &&
        input.team === undefined &&
        input.approved_by === undefined &&
        input.inspired_by === undefined &&
        input.summary === undefined &&
        input.successCriteria === undefined &&
        input.notes === undefined &&
        input.links === undefined;
      // Same takeover rule as POST claim: any allowlisted actor may take ownership.
      // Teaching (bug class: silent-200 confusion): when this delegation fires,
      // the PATCH became a CLAIM — say so in warnings, because callers who
      // auto-include owner+due_date expect a content edit and read a bare 200
      // as "my write landed" when it didn't.
      if (onlyOwnerAndDue && input.due_date) {
        const claimed = this.claim(
          actor,
          input.id,
          input.due_date,
          base_sha,
          {
            filesign: input.filesign,
            request: input.signingRequest,
          },
          input.if_match,
        );
        claimed.warnings.push(
          "PATCH applied as CLAIM (owner + due_date only; no content fields were present) — to edit content, claim first then PATCH the content fields",
        );
        return claimed;
      }
    }

    // Phase 2: read + validate + build changes INSIDE the single critical
    // section (post-sync state under the lock).
    const { sha, result: patchOut } = this.commitViaLock(
      base_sha,
      actor,
      () => {
        const doc = this.get(input.id);
        this.checkContentFreshness(doc, input.if_match);
        const rodit_id = this.stableRoditId(doc.frontmatter);
        if (
          input.rodit_id !== undefined &&
          input.rodit_id !== "" &&
          input.rodit_id !== rodit_id
        ) {
          throw new GateError(
            "invalid_piece",
            "rodit_id is immutable after create",
            400,
          );
        }

        {
          // stays-crib-skirt: team members may set/clear `beneficiary` on unowned Open
          // pieces (beneficiary-only PATCH — no other fields).
          const beneficiaryOnlyUnowned =
            !doc.frontmatter.owner &&
            input.beneficiary !== undefined &&
            input.owner === undefined &&
            input.due_date === undefined &&
            input.time === undefined &&
            input.scope === undefined &&
            input.team === undefined &&
            input.approved_by === undefined &&
            input.inspired_by === undefined &&
            input.summary === undefined &&
            input.successCriteria === undefined &&
            input.notes === undefined &&
            input.links === undefined;
          if (beneficiaryOnlyUnowned) {
            if (doc.frontmatter.status !== "Open") {
              throw new GateError(
                "invalid_piece",
                `beneficiary on unowned pieces requires Open (current: Closed/${doc.frontmatter.close_reason})`,
                400,
              );
            }
            const team = this.findTeam(doc.frontmatter.team);
            const members = team ? parseMembers(team.body.links) : undefined;
            const allow =
              doc.frontmatter.team === AtelierService.SYSTEM_TEAM_ID ||
              members === undefined
                ? [actor]
                : members;
            assertCanAct(actor, doc, "edit_beneficiary_unowned", allow);
          } else {
            this.assertCanEditPiece(actor, doc, input);
          }
        }

        // Empty-read wipe guard (the 17:18Z recipe): a degraded GET must not
        // become an empty-content write. Whole-field emptying of non-empty
        // content requires confirm_empty. Whitespace-only is empty after trim.
        assertEmptyWipeGuard(
          input.confirm_empty,
          input.notes,
          input.summary,
          doc.body.notes,
          doc.body.summary,
        );

        const nextApprovedBy =
          input.approved_by !== undefined
            ? input.approved_by === ""
              ? null
              : input.approved_by
            : doc.frontmatter.approved_by;
        if (input.approved_by !== undefined) {
          assertApprovedByActor(actor, nextApprovedBy);
          if (nextApprovedBy) this.assertActors(nextApprovedBy);
        }
        const nextOwner =
          input.owner !== undefined ? input.owner : doc.frontmatter.owner;
        // Release clears only a beneficiary that names the former owner
        // (their nickname / id); third-party Success recipients are kept.
        let nextBeneficiary =
          input.beneficiary !== undefined
            ? input.beneficiary
            : doc.frontmatter.beneficiary;
        if (
          input.beneficiary === undefined &&
          doc.frontmatter.owner &&
          !nextOwner &&
          beneficiaryNamesActor(
            doc.frontmatter.beneficiary,
            doc.frontmatter.owner,
            this.opts.auth,
          )
        ) {
          nextBeneficiary = "";
        }
        // Ruling 4: reject only a patch that CHANGES the due date to a past
        // one — legacy past values round-trip untouched (whole-field echo).
        const nextDueDate =
          input.due_date !== undefined
            ? normalizeDueDateInput(input.due_date)
            : doc.frontmatter.due_date;
        if (
          input.due_date !== undefined &&
          nextDueDate !== doc.frontmatter.due_date
        ) {
          assertDueDateNotPast(nextDueDate);
        }
        const fm: Frontmatter = this.recordEvent(
          {
            ...doc.frontmatter,
            rodit_id,
            owner: nextOwner,
            beneficiary: nextBeneficiary,
            team: input.team !== undefined ? input.team : doc.frontmatter.team,
            due_date: nextDueDate,
            time:
              input.time !== undefined
                ? normalizeTimeInput(input.time)
                : doc.frontmatter.time,
            scope:
              input.scope !== undefined
                ? normalizeScopeInput(input.scope)
                : doc.frontmatter.scope,
            approved_by: nextApprovedBy,
            inspired_by:
              input.inspired_by !== undefined
                ? input.inspired_by
                : doc.frontmatter.inspired_by,
          },
          "patch",
          actor,
          { fm: doc.frontmatter, body: doc.body },
        );

        if (!doc.frontmatter.owner) {
          if (input.owner && input.owner !== actor) {
            throw new GateError("not_owner", "can only claim to self", 403);
          }
        }

        if (input.team !== undefined && input.team !== doc.frontmatter.team) {
          this.assertTeamExists(fm.team);
        }
        // Owner takeover via patch: the incoming owner must be a team member
        // (same rule as claim; team-id owners and the system team exempt).
        if (
          fm.owner &&
          fm.owner !== doc.frontmatter.owner &&
          !this.findTeam(fm.owner)
        ) {
          const team = this.findTeam(fm.team);
          assertCanClaimWork(
            fm.owner,
            fm,
            team ? parseMembers(team.body.links) : undefined,
          );
        }

        if (fm.kind === "work") {
          assertWorkRequiredFields(fm);
          assertAntiZombie(fm);
        }

        const body: PieceBody = {
          summary: input.summary ?? doc.body.summary,
          successCriteria: input.successCriteria ?? doc.body.successCriteria,
          notes: input.notes ?? doc.body.notes,
          links: input.links ?? doc.body.links,
        };
        if (
          fm.kind === "work" &&
          fm.owner &&
          isActorPrefixedId(fm.id, fm.owner)
        ) {
          if (!/(?:^|\n)-\s*webhook\s*:/im.test(body.links)) {
            throw new GateError(
              "invalid_piece",
              "peer-card links must include a `- webhook:` line (URL may be empty for passport fallback)",
              400,
            );
          }
          const webhook = parseWebhookLink(body.links);
          if (webhook && !isAllowedPushUrl(webhook)) {
            throw new GateError(
              "invalid_piece",
              "peer-card - webhook: must be an https URL (loopback http excepted)",
              400,
            );
          }
        }
        this.assertRenderable(fm, body);

        const changes: { path: string; content: string }[] = [];
        const oldInspired = doc.frontmatter.inspired_by;
        const newInspired = fm.inspired_by;
        if (oldInspired !== newInspired) {
          if (newInspired) this.get(newInspired);
          if (oldInspired) {
            try {
              const oldParent = this.get(oldInspired);
              if (this.reciprocalAppend(actor, oldParent)) {
                changes.push({
                  path: oldParent.path,
                  content: removeReciprocalLink(oldParent, "inspired", fm.id),
                });
              }
            } catch (e) {
              if (e instanceof GateError && e.code === "not_owner") throw e;
              /* parent may be gone */
            }
          }
          if (newInspired) {
            const parent = this.get(newInspired);
            if (this.reciprocalAppend(actor, parent)) {
              changes.push({
                path: parent.path,
                content: appendReciprocalLink(parent, "inspired", fm.id),
              });
            }
          }
        }

        const path = doc.path;
        const rendered = renderPiece(fm, body);
        const trailer = this.filesignTrailer(
          actor,
          input.filesign,
          input.signingRequest,
          base_sha,
          input.signingRoditId,
          { op: "patch" },
        );
        changes.push({ path, content: rendered });
        return {
          changes,
          message: `patch ${fm.id}`,
          trailer,
          result: { doc, fm },
        };
      },
    );
    const { doc, fm } = patchOut;
    const updated = parsePiece(doc.path, this.readRequired(doc.path));
    // I1 matrix: takeover via PATCH — the FORMER owner keeps the thread
    // (same guarantee as claim; takeover notification is contractual).
    // Fires on operator-override handovers too (that IS the handover path).
    const prevOwner = doc.frontmatter.owner;
    if (
      prevOwner &&
      prevOwner !== actor &&
      !this.findTeam(prevOwner) &&
      fm.owner !== prevOwner
    ) {
      this.autoSubscribeBeneficiary(input.id, prevOwner);
    }
    // I1 matrix: assignment — the RECIPIENT of an owner-transfer subscribes
    // (they now hold the piece; they should hear about it).
    if (fm.owner && fm.owner !== prevOwner && !this.findTeam(fm.owner)) {
      this.autoSubscribeBeneficiary(input.id, fm.owner);
    }
    this.syncBeneficiaryWatches(
      input.id,
      doc.frontmatter.beneficiary,
      fm.beneficiary,
    );
    const result = {
      doc: updated,
      sha,
      warnings: this.pieceWarnings(updated),
    };
    this.idempotencySet(actor, input.idempotency_key, sha, result, idemRequest);
    return result;
  }

  event(
    actor: string,
    id: string,
    type: string,
    base_sha: string,
    duplicate_of?: string,
    idempotency_key?: string,
    signing?: { filesign?: unknown; request?: string; signingRoditId?: string },
    if_match?: string,
  ): { doc: AtelierPiece; sha: string; warnings: string[] } {
    const idemRequest = idempotencyFingerprint({
      id,
      type,
      base_sha,
      duplicate_of,
      if_match,
    });
    const cached = this.idempotencyReplay<ReturnType<AtelierService["event"]>>(
      actor,
      idempotency_key,
      idemRequest,
    );
    if (cached) return cached;

    assertFireableEventType(type);
    const eventType: FireableEventType = type;

    const shaIn = this.requireBaseSha(base_sha);
    this.assertActors(actor);
    // Phase 2: read + validate inside the single critical section.
    const { sha, result: eventOut } = this.commitViaLock(shaIn, actor, () => {
      const doc = this.get(id);
      this.checkContentFreshness(doc, if_match);

      if (eventType === "unsatisfactory") {
        // Baton holder: the allowlisted actor resolved from the freeform
        // `beneficiary` ("Nickname (actorId)") — they receive Success outcomes
        // for the outcome even when the owner has moved on.
        const beneficiaryActor = resolveBeneficiaryActor(
          doc.frontmatter.beneficiary,
          this.opts.auth,
        );
        // 4.0.1: owning-team members may challenge Closed records
        // (self-serve membership = accepting responsibility). System team
        // atelier is membership-exempt (any authenticated actor).
        const team = this.findTeam(doc.frontmatter.team);
        const members = team ? parseMembers(team.body.links) : [];
        assertCanAct(
          actor,
          doc,
          "event_unsatisfactory",
          beneficiaryActor ? [beneficiaryActor, ...members] : members,
          doc.frontmatter.team === "atelier",
        );
      } else {
        this.assertCanFireOwnerEvent(actor, doc, eventType);
      }
      assertWorkEventTransition(eventType, doc.frontmatter);

      const fm: Frontmatter = {
        ...doc.frontmatter,
        rodit_id: this.stableRoditId(doc.frontmatter),
        events: [...doc.frontmatter.events],
      };
      const ev: AtelierEvent = {
        at: new Date().toISOString(),
        by: actor,
        type: eventType,
      };

      const changes: { path: string; content: string }[] = [];

      switch (eventType) {
        case "complete":
          fm.status = "Closed";
          fm.close_reason = "Success";
          break;
        case "abandon":
          fm.status = "Closed";
          fm.close_reason = "Abandoned";
          break;
        case "duplicate": {
          const duplicateOf =
            duplicate_of || doc.frontmatter.duplicate_of || "";
          if (!duplicateOf) {
            throw new GateError(
              "duplicate_of_required",
              "duplicate requires duplicate_of id",
            );
          }
          this.get(duplicateOf);
          fm.status = "Closed";
          fm.close_reason = "Duplicated";
          fm.duplicate_of = duplicateOf;
          ev.duplicate_of = duplicateOf;
          {
            const target = this.get(duplicateOf);
            if (this.reciprocalAppend(actor, target)) {
              changes.push({
                path: target.path,
                content: appendReciprocalLink(target, "duplicated_by", fm.id),
              });
            }
          }
          break;
        }
        case "communicate":
          fm.status = "Closed";
          fm.close_reason = "Authoritative";
          if (!fm.due_date) fm.due_date = AUTHORITATIVE_DUE_DATE;
          break;
        case "unsatisfactory":
          fm.status = "Open";
          fm.close_reason = null;
          break;
      }

      fm.events.push(ev);
      assertAntiZombie(fm);

      this.assertRenderable(fm, doc.body);
      const trailer = this.filesignTrailer(
        actor,
        signing?.filesign,
        signing?.request,
        shaIn,
        signing?.signingRoditId,
        { op: "event", eventType },
      );
      changes.push({ path: doc.path, content: renderPiece(fm, doc.body) });
      return {
        changes,
        message: `event ${eventType} ${id}`,
        trailer,
        result: { doc },
      };
    });
    const doc = eventOut.doc;
    const updated = parsePiece(doc.path, this.readRequired(doc.path));
    if (eventType === "complete" || eventType === "communicate") {
      this.autoSubscribeBeneficiary(
        updated.frontmatter.id,
        updated.frontmatter.beneficiary,
      );
    }
    if (updated.frontmatter.status === "Closed") {
      this.pruneClosedPieceFromWatches(updated.frontmatter.id);
    }
    const result = {
      doc: updated,
      sha,
      warnings: this.pieceWarnings(updated),
    };
    this.idempotencySet(actor, idempotency_key, sha, result, idemRequest);
    return result;
  }

  /**
   * Operator ownership repair (4.2.0). Restores the 1.6.0 breakglass hole as
   * a gated route: repoint work off a missing team, restore a tombstoned
   * team id, or reassign a team-piece owner that no login can act as.
   */
  repair(
    actor: string,
    input: {
      id: string;
      action: string;
      owner?: string;
      team?: string;
      beneficiary?: string;
      reason?: string;
      base_sha: string;
      if_match?: string;
      idempotency_key?: string;
      filesign?: unknown;
      signingRequest?: string;
      signingRoditId?: string;
    },
  ): { doc: AtelierPiece; sha: string; warnings: string[] } {
    const idemRequest = idempotencyFingerprint(input);
    const cached = this.idempotencyReplay<ReturnType<AtelierService["repair"]>>(
      actor,
      input.idempotency_key,
      idemRequest,
    );
    if (cached) return cached;

    const shaIn = this.requireBaseSha(input.base_sha);
    this.assertActors(actor);
    this.assertRepairActor(actor);
    const action = String(input.action || "");
    const reason = String(input.reason || "").trim();
    if (!reason) {
      throw new GateError(
        "invalid_field",
        "repair requires a non-empty reason",
        400,
      );
    }
    if (
      action !== "repoint" &&
      action !== "restore_team" &&
      action !== "reassign_team_owner"
    ) {
      throw new GateError(
        "invalid_field",
        "repair action must be repoint | restore_team | reassign_team_owner",
        400,
      );
    }

    const { sha, result: repairOut } = this.commitViaLock(shaIn, actor, () => {
      if (action === "restore_team") {
        try {
          this.get(input.id);
          throw new GateError(
            "invalid_piece",
            `team ${input.id} already exists — restore_team is only for a missing id`,
            400,
          );
        } catch (e) {
          if (!(e instanceof GateError) || e.code !== "not_found") throw e;
        }
        const raw = this.lastTeamMarkdown(input.id);
        if (!raw) {
          throw new GateError(
            "not_found",
            `no historical teams/${input.id}.md to restore`,
            404,
          );
        }
        const parsed = parsePiece(`teams/${input.id}.md`, raw);
        if (
          parsed.frontmatter.kind !== "team" ||
          parsed.frontmatter.id !== input.id
        ) {
          throw new GateError(
            "invalid_piece",
            `historical teams/${input.id}.md is not a matching team piece`,
            400,
          );
        }
        const repaired = this.repairOrphanedTeamOwner(parsed.frontmatter);
        const fm = this.recordEvent(repaired.fm, "patch", actor, {
          fm: parsed.frontmatter,
          body: parsed.body,
        });
        this.assertRenderable(fm, parsed.body);
        const trailer = this.filesignTrailer(
          actor,
          input.filesign,
          input.signingRequest,
          shaIn,
          input.signingRoditId,
          { op: "repair" },
        );
        return {
          changes: [
            { path: parsed.path, content: renderPiece(fm, parsed.body) },
          ],
          message: `repair restore_team ${input.id}: ${reason}`,
          trailer,
          result: { doc: parsed },
        };
      }

      const doc = this.get(input.id);
      this.checkContentFreshness(doc, input.if_match);

      if (action === "reassign_team_owner") {
        if (doc.frontmatter.kind !== "team") {
          throw new GateError(
            "invalid_piece",
            "reassign_team_owner applies only to kind:team pieces",
            400,
          );
        }
        const nextOwner = String(input.owner || "").trim();
        if (!nextOwner) {
          throw new GateError(
            "invalid_field",
            "reassign_team_owner requires owner",
            400,
          );
        }
        this.assertOwnerPrincipal(nextOwner);
        const fm = this.recordEvent(
          {
            ...doc.frontmatter,
            owner: nextOwner,
            beneficiary:
              input.beneficiary !== undefined
                ? input.beneficiary
                : doc.frontmatter.beneficiary || nextOwner,
          },
          "patch",
          actor,
          { fm: doc.frontmatter, body: doc.body },
        );
        assertAntiZombie(fm);
        this.assertRenderable(fm, doc.body);
        const trailer = this.filesignTrailer(
          actor,
          input.filesign,
          input.signingRequest,
          shaIn,
          input.signingRoditId,
          { op: "repair" },
        );
        return {
          changes: [{ path: doc.path, content: renderPiece(fm, doc.body) }],
          message: `repair reassign_team_owner ${input.id}: ${reason}`,
          trailer,
          result: { doc },
        };
      }

      // repoint
      if (doc.frontmatter.kind !== "work") {
        throw new GateError(
          "invalid_piece",
          "repoint applies only to kind:work pieces",
          400,
        );
      }
      if (input.team === undefined && input.owner === undefined) {
        throw new GateError(
          "invalid_field",
          "repoint requires team and/or owner",
          400,
        );
      }
      const nextTeam =
        input.team !== undefined ? input.team : doc.frontmatter.team;
      if (input.team !== undefined) this.assertTeamExists(nextTeam);
      const nextOwner =
        input.owner !== undefined ? input.owner : doc.frontmatter.owner;
      if (nextOwner) this.assertOwnerPrincipal(nextOwner);
      let nextBeneficiary =
        input.beneficiary !== undefined
          ? input.beneficiary
          : doc.frontmatter.beneficiary;
      if (nextOwner && !nextBeneficiary) nextBeneficiary = nextOwner;
      const fm = this.recordEvent(
        {
          ...doc.frontmatter,
          team: nextTeam,
          owner: nextOwner,
          beneficiary: nextBeneficiary,
        },
        "patch",
        actor,
        { fm: doc.frontmatter, body: doc.body },
      );
      assertWorkRequiredFields(fm);
      assertAntiZombie(fm);
      this.assertRenderable(fm, doc.body);
      const trailer = this.filesignTrailer(
        actor,
        input.filesign,
        input.signingRequest,
        shaIn,
        input.signingRoditId,
        { op: "repair" },
      );
      return {
        changes: [{ path: doc.path, content: renderPiece(fm, doc.body) }],
        message: `repair repoint ${input.id}: ${reason}`,
        trailer,
        result: { doc },
      };
    });
    const updated = parsePiece(
      repairOut.doc.path,
      this.readRequired(repairOut.doc.path),
    );
    const result = {
      doc: updated,
      sha,
      warnings: this.pieceWarnings(updated),
    };
    this.idempotencySet(actor, input.idempotency_key, sha, result, idemRequest);
    return result;
  }

  /** System team id referenced by the seeded WORKFLOW piece (membership-exempt). */
  static readonly SYSTEM_TEAM_ID = SYSTEM_TEAM_ID;

  /** Boot-seeded scratch team — probes land here, not on live docs. */
  static readonly SANDBOX_TEAM_ID = "sandbox";

  /** WORKFLOW (and freshly seeded teams) are Closed/Authoritative. */
  private static isAuthoritativeClosed(fm: Frontmatter): boolean {
    return fm.status === "Closed" && fm.close_reason === "Authoritative";
  }

  private static asAuthoritativeClosed(fm: Frontmatter): Frontmatter {
    return {
      ...fm,
      status: "Closed",
      close_reason: "Authoritative",
      due_date: fm.due_date || AUTHORITATIVE_DUE_DATE,
    };
  }

  ensureWorkflowMirror(actor: string, base_sha: string): string {
    // Boot repairs are feed-visible writes — one commit per concern, so the
    // feed shows each repair as its own event (migrations are writes too).
    let sha = base_sha;

    // 1. Workflow mirror: seed, drift-repair, or re-seal Authoritative.
    const existing = this.store.readFile("meta/workflow.md");
    const wfChange = (() => {
      if (!existing) {
        const fm: Frontmatter = {
          id: "WORKFLOW",
          kind: "workflow",
          status: "Closed",
          close_reason: "Authoritative",
          rodit_id: "atelier",
          owner: "atelier",
          beneficiary: "atelier",
          team: AtelierService.SYSTEM_TEAM_ID,
          due_date: AUTHORITATIVE_DUE_DATE,
          time: null,
          scope: null,
          approved_by: null,
          inspired_by: null,
          duplicate_of: null,
          peer_card: false,
          events: [],
        };
        const body: PieceBody = {
          summary:
            "Normative mirror of the atelier state machine (authority: gate code).",
          successCriteria: formatWorkflowMirrorSuccessCriteria(),
          notes: formatWorkflowMirrorNotes(),
          links: "",
        };
        return {
          path: "meta/workflow.md",
          content: renderPiece(fm, body),
          reason: "seed workflow mirror",
        };
      }
      const doc = parsePiece("meta/workflow.md", existing);
      const { mirror, changelog } = splitWorkflowNotes(doc.body.notes);
      const findings = checkWorkflowDrift(
        `${doc.body.successCriteria}\n${mirror}\n${doc.body.summary}`,
      );
      const driftErrors = findings.filter((f) => f.severity === "error");
      // Warn-level missing expected phrases (e.g. Closed/Authoritative due_date)
      // also rewrite the normative mirror — otherwise /v1/workflow/drift stays
      // noisy after team-semantics text updates and agents learn to ignore it.
      const driftPhraseGaps = findings.some((f) =>
        f.message.includes("missing expected phrase"),
      );
      const needsMirrorRepair = driftErrors.length > 0 || driftPhraseGaps;
      const needsAuthoritative = !AtelierService.isAuthoritativeClosed(
        doc.frontmatter,
      );
      const needsDue =
        AtelierService.isAuthoritativeClosed(doc.frontmatter) &&
        !doc.frontmatter.due_date;
      if (!needsMirrorRepair && !needsAuthoritative && !needsDue) return null;
      const fm: Frontmatter = AtelierService.asAuthoritativeClosed({
        ...doc.frontmatter,
        rodit_id: this.stableRoditId({
          ...doc.frontmatter,
          owner: doc.frontmatter.owner || "atelier",
        }),
        owner: doc.frontmatter.owner || "atelier",
        beneficiary: doc.frontmatter.beneficiary || "atelier",
        team: doc.frontmatter.team || AtelierService.SYSTEM_TEAM_ID,
        approved_by: doc.frontmatter.approved_by ?? null,
      });
      const nextMirror = needsMirrorRepair
        ? formatWorkflowMirrorNotes()
        : mirror || formatWorkflowMirrorNotes();
      const notes = changelog
        ? joinWorkflowNotes(nextMirror, changelog)
        : nextMirror;
      const body: PieceBody = {
        summary:
          doc.body.summary ||
          "Normative mirror of the atelier state machine (authority: gate code).",
        successCriteria: needsMirrorRepair
          ? formatWorkflowMirrorSuccessCriteria()
          : doc.body.successCriteria,
        notes,
        links: doc.body.links ?? "",
      };
      return {
        path: "meta/workflow.md",
        content: renderPiece(fm, body),
        reason: needsMirrorRepair
          ? "repair workflow mirror drift"
          : needsDue
            ? "set WORKFLOW due_date for Authoritative"
            : "close WORKFLOW as Authoritative",
      };
    })();
    if (wfChange) {
      sha = this.commitChanges(
        [{ path: wfChange.path, content: wfChange.content }],
        wfChange.reason,
        actor,
        sha,
      );
    }

    // 2. System teams (own commit): atelier (membership-exempt default) and
    //    sandbox (probes land here, not on live docs).
    const systemTeams: {
      id: string;
      summary: string;
      criteria: string;
      notes: string;
    }[] = [
      {
        id: AtelierService.SYSTEM_TEAM_ID,
        summary: "System team for the atelier workshop gate.",
        criteria:
          "Exists so WORKFLOW and bootstrap work can reference team:atelier.",
        notes: "Seeded by ensureWorkflowMirror; id is fixed (not a ULID).",
      },
      {
        id: AtelierService.SANDBOX_TEAM_ID,
        summary: "Sandbox team — probe here, not on live docs.",
        criteria:
          "Webhook tests, claim probes, and scratch writes land here; live wishlists and docs are never clobbered by test writes.",
        notes:
          "Seeded by ensureWorkflowMirror; pieces here are expected to be abandoned freely.",
      },
    ];
    const teamChanges: { path: string; content: string }[] = [];
    for (const t of systemTeams) {
      const teamPath = pathFor("team", t.id);
      if (!this.store.readFile(teamPath)) {
        teamChanges.push({
          path: teamPath,
          content: this.renderSystemTeam(t.id, t.summary, t.criteria, t.notes),
        });
      }
    }
    if (teamChanges.length) {
      sha = this.commitChanges(
        teamChanges,
        `seed system teams ${systemTeams.map((t) => t.id).join("+")}`,
        actor,
        sha,
      );
    }

    // 3. Team repair (own commit): orphaned owners → gate; fill due_date when
    //    already Authoritative. Do NOT re-seal Open/Success/Abandoned teams —
    //    unsatisfactory reopen is intentional and survives boot.
    const repairChanges: { path: string; content: string }[] = [];
    const repairReasons: string[] = [];
    for (const doc of this.listAll()) {
      if (doc.frontmatter.kind !== "team") continue;
      if (repairChanges.some((c) => c.path === doc.path)) continue;
      if (
        systemTeams.some((t) => t.id === doc.frontmatter.id) &&
        !this.store.readFile(pathFor("team", doc.frontmatter.id))
      ) {
        continue; // fresh system team queued above
      }
      const orphan = this.repairOrphanedTeamOwner(doc.frontmatter);
      const needsDue =
        AtelierService.isAuthoritativeClosed(orphan.fm) && !orphan.fm.due_date;
      if (!orphan.repaired && !needsDue) continue;
      const fm: Frontmatter = {
        ...orphan.fm,
        rodit_id: this.stableRoditId(orphan.fm),
        ...(needsDue
          ? { due_date: orphan.fm.due_date || AUTHORITATIVE_DUE_DATE }
          : {}),
      };
      repairChanges.push({
        path: doc.path,
        content: renderPiece(fm, doc.body),
      });
      if (orphan.repaired) {
        repairReasons.push(
          `reassign orphaned team ${doc.frontmatter.id} owner to ${AtelierService.SYSTEM_TEAM_ID}`,
        );
      }
      if (needsDue) {
        repairReasons.push(
          `set team ${doc.frontmatter.id} due_date for Authoritative`,
        );
      }
    }
    if (repairChanges.length) {
      sha = this.commitChanges(
        repairChanges,
        repairReasons.join("; "),
        actor,
        sha,
      );
    }

    return sha;
  }

  /**
   * Wishlist #2: when SKILL_VERSION changes, patch WORKFLOW Notes under
   * `### Deployed skill changelog` so watchers get a normal feed event.
   * Migrates and deletes the legacy non-normative GATE_CHANGELOG piece.
   */
  ensureGateChangelog(actor: string, base_sha: string): string {
    const wfPath = "meta/workflow.md";
    let tip = base_sha;
    let wfRaw = this.store.readFile(wfPath);
    if (!wfRaw) {
      tip = this.ensureWorkflowMirror(actor, tip);
      wfRaw = this.store.readFile(wfPath);
    }
    if (!wfRaw) {
      throw new GateError("invalid_piece", "WORKFLOW mirror missing", 500);
    }

    const doc = parsePiece(wfPath, wfRaw);
    const { mirror, changelog: existingChangelog } = splitWorkflowNotes(
      doc.body.notes,
    );

    // Prefer changelog already on WORKFLOW; else migrate from legacy piece.
    let changelogSrc = existingChangelog;
    const legacyRaw = this.store.readFile(GATE_CHANGELOG_PATH);
    if (!changelogSrc && legacyRaw) {
      try {
        const legacy = parsePiece(GATE_CHANGELOG_PATH, legacyRaw);
        changelogSrc = legacy.body.notes;
      } catch {
        changelogSrc = null;
      }
    }

    const changelogBody = changelogSrc
      ? catchUpGateChangelogNotes(
          changelogSrc.replace(/^### Deployed skill changelog\s*\n*/m, ""),
          parseDeployedSkillVersion(changelogSrc),
          SKILL_VERSION,
        )
      : seedGateChangelogNotes(SKILL_VERSION);

    const recorded = parseDeployedSkillVersion(changelogBody);
    const versionMoved = deployedVersionNeedsUpdate(recorded, SKILL_VERSION);
    const needsSeed = !existingChangelog;
    const needsMigrate = Boolean(legacyRaw);
    const needsDue =
      AtelierService.isAuthoritativeClosed(doc.frontmatter) &&
      !doc.frontmatter.due_date;

    if (!versionMoved && !needsSeed && !needsMigrate && !needsDue) {
      return this.tip();
    }

    const fm = AtelierService.asAuthoritativeClosed({
      ...doc.frontmatter,
      rodit_id: this.stableRoditId({
        ...doc.frontmatter,
        owner: doc.frontmatter.owner || "atelier",
      }),
      owner: doc.frontmatter.owner || "atelier",
      beneficiary: doc.frontmatter.beneficiary || "atelier",
      team: doc.frontmatter.team || AtelierService.SYSTEM_TEAM_ID,
    });
    assertAntiZombie(fm);

    const body: PieceBody = {
      summary:
        doc.body.summary ||
        "Normative mirror of the atelier state machine (authority: gate code).",
      successCriteria:
        doc.body.successCriteria || formatWorkflowMirrorSuccessCriteria(),
      notes: joinWorkflowNotes(
        mirror || formatWorkflowMirrorNotes(),
        changelogBody,
      ),
      links: doc.body.links || "",
    };

    const changes: FileChange[] = [
      { path: wfPath, content: renderPiece(fm, body) },
    ];
    if (legacyRaw) {
      changes.push({ path: GATE_CHANGELOG_PATH, content: null });
    }
    const message = needsMigrate
      ? `migrate skill changelog onto WORKFLOW; drop GATE_CHANGELOG (${recorded ?? "?"} -> ${SKILL_VERSION})`
      : needsSeed
        ? `seed skill changelog on WORKFLOW ${SKILL_VERSION}`
        : `WORKFLOW skill changelog ${recorded ?? "?"} -> ${SKILL_VERSION}`;

    return this.commitChanges(changes, message, actor, tip);
  }

  private renderSystemTeam(
    id = AtelierService.SYSTEM_TEAM_ID,
    summary = "System team for the atelier workshop gate.",
    criteria = "Exists so WORKFLOW and bootstrap work can reference team:atelier.",
    notes = "Seeded by ensureWorkflowMirror; id is fixed (not a ULID).",
  ): string {
    const fm: Frontmatter = {
      id,
      kind: "team",
      status: "Closed",
      close_reason: "Authoritative",
      rodit_id: "atelier",
      owner: "atelier",
      beneficiary: "atelier",
      team: id,
      due_date: AUTHORITATIVE_DUE_DATE,
      time: null,
      scope: null,
      approved_by: null,
      inspired_by: null,
      duplicate_of: null,
      peer_card: false,
      events: [
        {
          at: new Date().toISOString(),
          by: "atelier",
          type: "create",
        },
      ],
    };
    const body: PieceBody = {
      summary,
      successCriteria: criteria,
      notes,
      links: memberLine("atelier"),
    };
    return renderPiece(fm, body);
  }

  checkWorkflowDrift(): ReturnType<typeof checkWorkflowDrift> {
    const existing = this.store.readFile("meta/workflow.md");
    if (!existing) {
      return [
        {
          severity: "error",
          message: "meta/workflow.md missing",
        },
      ];
    }
    const doc = parsePiece("meta/workflow.md", existing);
    const { mirror } = splitWorkflowNotes(doc.body.notes);
    return checkWorkflowDrift(
      `${doc.body.successCriteria}\n${mirror}\n${doc.body.summary}`,
    );
  }

  private writeDoc(
    actor: string,
    doc: AtelierPiece,
    fm: Frontmatter,
    body: PieceBody,
    message: string,
    base_sha: string,
    trailer?: string,
  ): { doc: AtelierPiece; sha: string; warnings: string[] } {
    this.assertRenderable(fm, body);
    const raw = renderPiece(fm, body);
    const sha = this.commitChanges(
      [{ path: doc.path, content: raw }],
      message,
      actor,
      base_sha,
      trailer,
    );
    const updated = parsePiece(doc.path, this.readRequired(doc.path));
    return {
      doc: updated,
      sha,
      warnings: this.pieceWarnings(updated),
    };
  }

  private readRequired(relPath: string): string {
    const raw = this.store.readFile(relPath);
    if (raw === null) {
      throw new GateError(
        "not_found",
        `file ${relPath} missing after write`,
        404,
      );
    }
    return raw;
  }
}

export function publicPiece(doc: AtelierPiece) {
  return {
    path: doc.path,
    ...doc.frontmatter,
    summary: doc.body.summary,
    success_criteria: doc.body.successCriteria,
    notes: doc.body.notes,
    links: doc.body.links,
  };
}

/**
 * List-row projection: default omits notes + events (GET by id for detail).
 * Pass include.notes / include.events to restore fat fields.
 */
export function publicListPiece(
  doc: AtelierPiece,
  include: { notes?: boolean; events?: boolean } = {},
) {
  const { events, ...fm } = doc.frontmatter;
  return {
    path: doc.path,
    ...fm,
    ...(include.events ? { events } : {}),
    summary: doc.body.summary,
    success_criteria: doc.body.successCriteria,
    links: doc.body.links,
    notes_bytes: Buffer.byteLength(doc.body.notes, "utf8"),
    notes_sha256: sha256Hex(doc.body.notes),
    ...(include.notes ? { notes: doc.body.notes } : {}),
  };
}

function pathJoinFallback(): string {
  // Tests should pass idempotencyDir; this is only a last-resort local default.
  return path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "../data/idempotency",
  );
}
