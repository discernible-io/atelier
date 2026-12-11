import path from "node:path";
import { fileURLToPath } from "node:url";
import { isPassportTokenId } from "./auth/rodit-id.js";
import type { AuthConfig } from "./auth/users.js";
import { assertKnownActor, isKnownActor } from "./auth/users.js";
import {
  canonicalRequest,
  claimTypeOf,
  filesignFromCommitMessage,
  filesignTrailerLine,
  normalizeFilesignInput,
  sha256Hex,
  verifyActorFilesign,
  verifyStoredPackage,
  whoOf,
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
import { type ListPiecesQuery, filterAndSortPieces } from "./docs/query.js";
import type { RepoStore } from "./git/types.js";
import {
  GATE_CHANGELOG_ID,
  GATE_CHANGELOG_PATH,
  catchUpGateChangelogNotes,
  deployedVersionNeedsUpdate,
  parseDeployedSkillVersion,
  seedGateChangelogNotes,
} from "./http/gate-changelog.js";
import { SKILL_VERSION } from "./http/skill-content.js";
import { newDocId } from "./ids/words.js";
import {
  CYCLES,
  CYCLES_ID,
  CYCLES_PATH,
  TEAM_EDITOR_CYCLE_KEY,
  checkCyclesDrift,
  cyclePieceNotes,
  cyclePieceSuccessCriteria,
  cycleSummary,
  findCycle,
  formatCyclesMirrorNotes,
  formatCyclesMirrorSuccessCriteria,
} from "./policy/cycles.js";
import { duplicateCreateWarnings } from "./policy/duplicates.js";
import {
  assertFireableEventType,
  assertWorkEventTransition,
} from "./policy/events.js";
import {
  type FireableEventType,
  SYSTEM_TEAM_ID,
  assertAntiZombie,
  assertApprovedByActor,
  assertCanAct,
  assertCanClaimWork,
  assertWorkRequiredFields,
  closedEditWarning,
  defaultDueDate,
  isActive,
  isBacklog,
  isOverdue,
  isPlannedBacklog,
  isPlannedOverdue,
  isUnplannedBacklog,
  overdueWarning,
  sortByDueDateAsc,
  staleClaimWarning,
} from "./policy/rules.js";
import { resolveBatonActor } from "./policy/user-baton.js";
import {
  checkWorkflowDrift,
  formatWorkflowMirrorNotes,
  formatWorkflowMirrorSuccessCriteria,
} from "./policy/workflow.js";
import { IdempotencyStore } from "./store/idempotency.js";
import type { WatchStore } from "./store/watches.js";
import {
  type AtelierEvent,
  type AtelierPiece,
  type Frontmatter,
  GateError,
  type PieceBody,
} from "./types.js";

export type ServiceOptions = {
  requireBaseSha?: boolean;
  auth?: AuthConfig;
  /** Bootstrap: allow creating work before any team exists when true. */
  allowMissingTeamBootstrap?: boolean;
  /** Durable idempotency directory on the data mount. */
  idempotencyDir?: string;
  /** Optional feed watches — baton auto-subscribe on complete/communicate. */
  watches?: WatchStore;
};

export type CreateWorkInput = {
  user: string;
  /** Optional — defaults to the membership-exempt system team (id "atelier"). */
  team?: string;
  owner?: string;
  due_date?: string | null;
  inspired_by?: string | null;
  summary: string;
  successCriteria: string;
  notes?: string;
  links?: string;
  base_sha: string;
  idempotency_key?: string;
  /** Optional identyclaw.filesign.v1 package (federated actors only). */
  filesign?: unknown;
  /** JCS canonical request string (op + body minus filesign) — computed by the transport. */
  signingRequest?: string;
  /** Federated session's Passport token id (JWT sub peer id) — identity binding. */
  signingRoditId?: string;
};

export type PatchWorkInput = {
  id: string;
  base_sha: string;
  /** Rejected if present and would change immutable rodit_id. */
  rodit_id?: string;
  owner?: string;
  user?: string;
  team?: string;
  due_date?: string | null;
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

export class AtelierService {
  private idempotency: IdempotencyStore;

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
    sessionRoditId?: string,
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
  ): {
    path: string;
    attestations: {
      seq: string;
      at: string;
      by: string;
      type: string;
      attested: boolean;
      who?: string | null;
      claimType?: string | null;
      verified?: boolean;
      reasons?: string[];
    }[];
  } {
    let doc: AtelierPiece | undefined;
    try {
      doc = this.get(idOrPath);
    } catch {
      doc = undefined;
    }
    const docPath = doc?.path ?? idOrPath;
    const log = this.store.logCommits({ maxCommits: 5000 });
    const out: ReturnType<AtelierService["attestations"]>["attestations"] = [];
    for (const commit of log) {
      if (out.length >= Math.max(1, Math.min(limit, 200))) break;
      const change = commit.changes.find((c) => c.path === docPath);
      if (!change) continue;
      const signed = filesignFromCommitMessage(commit.message);
      if (!signed) {
        out.push({
          seq: commit.sha,
          at: commit.at,
          by: commit.actor ?? "unknown",
          type: change.status,
          attested: false,
        });
        continue;
      }
      const report = verifyStoredPackage(signed.pkg);
      out.push({
        seq: commit.sha,
        at: commit.at,
        by: commit.actor ?? "unknown",
        type: change.status,
        attested: true,
        who: whoOf(signed.pkg),
        claimType: claimTypeOf(signed.pkg),
        verified: report.ok && report.verified,
        reasons: report.reasons ?? [],
      });
    }
    return { path: docPath, attestations: out };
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
        "op required (create_work|create_team|claim|patch|event)",
        400,
      );
    }
    const canonical = canonicalRequest(op, body);
    const pkg = normalizeFilesignInput(body.filesign);
    const report = verifyActorFilesign({
      pkg,
      canonicalRequest: canonical,
      baseSha: String(body.base_sha ?? ""),
      actorRoditId:
        sessionRoditId ||
        this.opts.auth?.actorToRodit.get(actor) ||
        (isPassportTokenId(actor) ? actor : ""),
    });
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
    ops: {
      op: "claim" | "patch" | "event";
      due_date?: string;
      type?: string;
      duplicate_of?: string;
      fields?: Partial<PatchWorkInput>;
    }[],
    base_sha: string,
    signing?: { filesign?: unknown; request?: string; signingRoditId?: string },
  ): {
    doc: AtelierPiece;
    sha: string;
    warnings: string[];
    applied: string[];
  } {
    const shaIn = this.requireBaseSha(base_sha);
    this.assertActors(actor);
    if (!ops.length) throw new GateError("invalid_piece", "ops required");
    const start = this.get(id);
    if (start.frontmatter.kind !== "work") {
      throw new GateError("invalid_piece", "transact applies to work pieces");
    }

    let fm: Frontmatter = { ...start.frontmatter };
    let body: PieceBody = { ...start.body };
    const applied: string[] = [];
    const changes: { path: string; content: string }[] = [];
    const now = () => new Date().toISOString();

    for (const step of ops) {
      const current = { path: start.path, frontmatter: fm, body, raw: "" };
      if (step.op === "claim") {
        assertCanAct(actor, current, "claim_self");
        const team = this.findTeam(fm.team);
        assertCanClaimWork(
          actor,
          fm,
          team ? parseMembers(team.body.links) : undefined,
        );
        if (!step.due_date) {
          throw new GateError("invalid_due_date", "claim op requires due_date");
        }
        fm = {
          ...fm,
          rodit_id: this.stableRoditId(fm),
          owner: actor,
          due_date: step.due_date,
        };
        applied.push("claim");
      } else if (step.op === "patch") {
        const f = step.fields ?? {};
        assertCanAct(actor, current, "edit");
        this.assertOwnerPrincipal(f.owner);
        const nextApproved =
          f.approved_by !== undefined
            ? f.approved_by === ""
              ? null
              : f.approved_by
            : fm.approved_by;
        if (f.approved_by !== undefined) {
          assertApprovedByActor(actor, nextApproved, false);
          if (nextApproved) this.assertActors(nextApproved);
        }
        fm = {
          ...fm,
          rodit_id: this.stableRoditId(fm),
          owner: f.owner !== undefined ? f.owner : fm.owner,
          user: f.user !== undefined ? f.user : fm.user,
          team: f.team !== undefined ? f.team : fm.team,
          due_date: f.due_date !== undefined ? f.due_date : fm.due_date,
          approved_by: nextApproved,
          inspired_by:
            f.inspired_by !== undefined ? f.inspired_by : fm.inspired_by,
        };
        if (f.team !== undefined && f.team !== start.frontmatter.team) {
          this.assertTeamExists(fm.team);
        }
        // Owner takeover via patch: the incoming owner must be a team member
        // (same rule as claim; team-id owners and the system team exempt).
        if (
          fm.owner &&
          fm.owner !== start.frontmatter.owner &&
          !this.findTeam(fm.owner)
        ) {
          const team = this.findTeam(fm.team);
          assertCanClaimWork(
            fm.owner,
            fm,
            team ? parseMembers(team.body.links) : undefined,
          );
        }
        body = {
          summary: f.summary ?? body.summary,
          successCriteria: f.successCriteria ?? body.successCriteria,
          notes: f.notes ?? body.notes,
          links: f.links ?? body.links,
        };
        applied.push("patch");
      } else if (step.op === "event") {
        const eventType = String(step.type || "");
        assertFireableEventType(eventType as FireableEventType);
        if (eventType === "unsatisfactory") {
          assertCanAct(actor, current, "event_unsatisfactory");
        } else {
          assertCanAct(actor, current, "event_owner");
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
          fm.close_reason = "Completed";
        } else if (eventType === "abandon") {
          fm.status = "Closed";
          fm.close_reason = "Abandoned";
        } else if (eventType === "communicate") {
          fm.status = "Closed";
          fm.close_reason = "Authoritative";
        } else if (eventType === "unsatisfactory") {
          fm.status = "Open";
          fm.close_reason = null;
        } else if (eventType === "duplicate") {
          if (!step.duplicate_of) {
            throw new GateError(
              "duplicate_of_required",
              "duplicate requires duplicate_of id",
            );
          }
          const target = this.get(step.duplicate_of);
          fm.status = "Closed";
          fm.close_reason = "Duplicated";
          fm.duplicate_of = step.duplicate_of;
          ev.duplicate_of = step.duplicate_of;
          changes.push({
            path: target.path,
            content: appendReciprocalLink(target, "duplicated_by", fm.id),
          });
        }
        fm = { ...fm, events: [...fm.events, ev] };
        applied.push(`event:${eventType}`);
      } else {
        throw new GateError("invalid_piece", `unknown op: ${String(step.op)}`);
      }
      if (fm.kind === "work" && fm.status === "Open") {
        assertWorkRequiredFields(fm);
        assertAntiZombie(fm);
      }
    }

    this.assertRenderable(fm, body);
    const trailer = this.filesignTrailer(
      actor,
      signing?.filesign,
      signing?.request,
      shaIn,
    );
    changes.push({
      path: start.path,
      content: renderPiece(fm, body),
    });
    const sha = this.store.writeFiles(
      changes,
      `transact ${applied.join("+")} ${id}`,
      actor,
      shaIn,
      trailer,
    );
    const updated = parsePiece(start.path, this.readRequired(start.path));
    if (
      applied.some((a) => a === "event:complete" || a === "event:communicate")
    ) {
      this.autoSubscribeBatonHolder(
        updated.frontmatter.id,
        updated.frontmatter.user,
      );
    }
    return {
      doc: updated,
      sha,
      warnings: this.pieceWarnings(updated),
      applied,
    };
  }

  requireBaseSha(baseSha: string | undefined): string {
    const sha = baseSha ?? "";
    if (this.opts.requireBaseSha && !sha) {
      throw new GateError(
        "cas_required",
        "base_sha is required — GET /v1/tip and send the current sha on mutations (development-only skip: ATELIER_REQUIRE_BASE_SHA=false)",
        400,
      );
    }
    return sha;
  }

  listAll(): AtelierPiece[] {
    const docs: AtelierPiece[] = [];
    for (const p of this.store.listMarkdownFiles()) {
      const raw = this.store.readFile(p);
      if (!raw) continue;
      try {
        docs.push(parsePiece(p, raw));
      } catch {
        /* skip invalid during list */
      }
    }
    return docs;
  }

  /** List with optional filters and sort (default: due_date asc). */
  list(query: ListPiecesQuery = {}): AtelierPiece[] {
    return filterAndSortPieces(this.listAll(), query);
  }

  get(id: string): AtelierPiece {
    const doc = this.listAll().find((d) => d.frontmatter.id === id);
    if (!doc) throw new GateError("not_found", `piece ${id} not found`, 404);
    return doc;
  }

  pieceWarnings(doc: AtelierPiece): string[] {
    const commits = this.store.pathHistory(doc.path, 50);
    const history = commits.map((c) => ({
      at: c.at,
      actor: c.actor,
    }));
    return [
      ...closedEditWarning(doc.frontmatter),
      ...overdueWarning(doc.frontmatter),
      ...staleClaimWarning(doc.frontmatter, history),
    ];
  }

  /** On complete/communicate, add resolved baton holder to feed watches (unless muted). */
  private autoSubscribeBatonHolder(pieceId: string, user: string): void {
    const watches = this.opts.watches;
    if (!watches) return;
    const baton = resolveBatonActor(user, this.opts.auth);
    if (!baton) return;
    void watches.addPieceWatch(baton, pieceId);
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
    const broken: { path: string; error: string }[] = [];
    for (const p of this.store.listMarkdownFiles()) {
      const raw = this.store.readFile(p);
      if (!raw) continue;
      try {
        parsePiece(p, raw);
      } catch (e) {
        broken.push({
          path: p,
          error: e instanceof Error ? e.message : String(e),
        });
      }
    }
    return broken;
  }

  history(
    idOrPath: string,
    limit = 20,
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
    const commits = this.store.pathHistory(path, limit);
    return {
      path,
      events: doc?.frontmatter.events ?? [],
      commits,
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
          work.filter((d) => {
            const commits = this.store.pathHistory(d.path, 50);
            const history = commits.map((c) => ({
              at: c.at,
              actor: c.actor,
            }));
            return staleClaimWarning(d.frontmatter, history).length > 0;
          }),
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

  /**
   * The knowledge-management cycle owner may edit the team piece: the KM
   * cycle maintains the team's Supporting Documentation, and the team piece
   * IS that documentation (meta/cycles.md authority, TEAM_EDITOR_CYCLE_KEY).
   */
  private teamAdditionalEditors(teamId: string): string[] {
    const km = this.listAll().find(
      (d) =>
        d.frontmatter.kind === "work" &&
        d.frontmatter.team === teamId &&
        d.frontmatter.cycle === TEAM_EDITOR_CYCLE_KEY,
    );
    return km?.frontmatter.owner ? [km.frontmatter.owner] : [];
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
        user: fm.user || fallback,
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

  private idempotencyGet(actor: string, key: string | undefined) {
    return this.idempotency.get(actor, key);
  }

  private idempotencySet(
    actor: string,
    key: string | undefined,
    tip: string,
    body: unknown,
  ): void {
    this.idempotency.set(actor, key, tip, body);
  }

  createWork(
    actor: string,
    input: CreateWorkInput,
  ): {
    doc: AtelierPiece;
    sha: string;
    warnings: string[];
  } {
    const cached = this.idempotencyGet(actor, input.idempotency_key);
    if (cached) return cached.body as ReturnType<AtelierService["createWork"]>;

    const user = typeof input.user === "string" ? input.user.trim() : "";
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
    if (!user) {
      throw new GateError("invalid_piece", "user is required", 400);
    }
    if (!summary) {
      throw new GateError("invalid_piece", "summary is required", 400);
    }
    if (!successCriteria) {
      throw new GateError("invalid_piece", "success_criteria is required", 400);
    }

    const base_sha = this.requireBaseSha(input.base_sha);
    // `user` is a freeform nickname — not an allowlisted actor.
    this.assertActors(actor, input.owner);
    this.assertTeamExists(team);

    const existing = this.listAll();
    const id = newDocId(existing.map((d) => d.frontmatter.id));
    const owner = input.owner ?? "";
    if (owner && owner !== actor) {
      throw new GateError(
        "forbidden",
        "on create, owner must be empty or self",
        403,
      );
    }
    const now = new Date().toISOString();
    const fm: Frontmatter = {
      id,
      kind: "work",
      status: "Open",
      close_reason: null,
      rodit_id: actor,
      owner,
      user,
      team,
      due_date: input.due_date ?? null,
      approved_by: null,
      inspired_by: input.inspired_by ?? null,
      duplicate_of: null,
      cycle: null,
      events: [{ at: now, by: actor, type: "create" }],
    };
    assertWorkRequiredFields(fm);
    assertAntiZombie(fm);
    if (fm.inspired_by) this.get(fm.inspired_by);

    const body: PieceBody = {
      summary,
      successCriteria,
      notes: input.notes ?? "",
      links: input.links ?? "",
    };
    this.assertRenderable(fm, body);

    const path = pathFor("work", id);
    const rendered = renderPiece(fm, body);
    const trailer = this.filesignTrailer(
      actor,
      input.filesign,
      input.signingRequest,
      base_sha,
      input.signingRoditId,
    );
    const changes: { path: string; content: string }[] = [
      { path, content: rendered },
    ];

    if (fm.inspired_by) {
      const parent = this.get(fm.inspired_by);
      changes.push({
        path: parent.path,
        content: appendReciprocalLink(parent, "inspired", id),
      });
    }

    const sha = this.store.writeFiles(
      changes,
      `create work ${id}`,
      actor,
      base_sha,
      trailer,
    );
    const doc = parsePiece(path, this.readRequired(path));
    const result = {
      doc,
      sha,
      warnings: [
        ...overdueWarning(doc.frontmatter),
        ...duplicateCreateWarnings(existing, team, summary),
      ],
    };
    this.idempotencySet(actor, input.idempotency_key, sha, result);
    return result;
  }

  createTeam(
    actor: string,
    input: {
      name: string;
      owner?: string;
      user: string;
      summary: string;
      successCriteria: string;
      base_sha: string;
      idempotency_key?: string;
      filesign?: unknown;
      signingRequest?: string;
      signingRoditId?: string;
      /** Materialize the 10 programme cycles (meta/cycles.md authority) as unowned work pieces of this team. */
      cycles?: boolean;
    },
  ): { doc: AtelierPiece; sha: string; created: AtelierPiece[] } {
    const cached = this.idempotencyGet(actor, input.idempotency_key);
    if (cached) return cached.body as ReturnType<AtelierService["createTeam"]>;

    const name = typeof input.name === "string" ? input.name.trim() : "";
    const user = typeof input.user === "string" ? input.user.trim() : "";
    const summary =
      typeof input.summary === "string" ? input.summary.trim() : "";
    const successCriteria =
      typeof input.successCriteria === "string"
        ? input.successCriteria.trim()
        : "";
    if (!name) {
      throw new GateError("invalid_piece", "name is required", 400);
    }
    if (!user) {
      throw new GateError("invalid_piece", "user is required", 400);
    }
    if (!successCriteria) {
      throw new GateError("invalid_piece", "success_criteria is required", 400);
    }

    const base_sha = this.requireBaseSha(input.base_sha);
    // `user` is a freeform nickname — not an allowlisted actor.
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
      user,
      team: id,
      due_date: null,
      approved_by: null,
      inspired_by: null,
      duplicate_of: null,
      cycle: null,
      events: [{ at: new Date().toISOString(), by: actor, type: "create" }],
    };
    const body: PieceBody = {
      summary: summary || name,
      successCriteria,
      notes: "",
      links: memberLine(actor),
    };
    this.assertRenderable(fm, body);
    const path = pathFor("team", id);

    // Cycle programme adoption: one unowned work piece per code-defined
    // cycle (frontmatter cycle:<key>), same commit as the team piece.
    // Members claim them (owner + due_date = next run date); join⇒claim
    // distributes ownership without any ceremony beyond joining.
    const changes: { path: string; content: string }[] = [
      { path, content: renderPiece(fm, body) },
    ];
    const created: AtelierPiece[] = [];
    if (input.cycles) {
      const takenIds = new Set(this.listAll().map((d) => d.frontmatter.id));
      takenIds.add(id);
      const now = new Date().toISOString();
      for (const c of CYCLES) {
        const cycleId = newDocId([...takenIds]);
        takenIds.add(cycleId);
        const cfm: Frontmatter = {
          id: cycleId,
          kind: "work",
          status: "Open",
          close_reason: null,
          rodit_id: actor,
          owner: "",
          user,
          team: id,
          due_date: null,
          approved_by: null,
          inspired_by: null,
          duplicate_of: null,
          cycle: c.key,
          events: [{ at: now, by: actor, type: "create" }],
        };
        const cbody: PieceBody = {
          summary: cycleSummary(c),
          successCriteria: cyclePieceSuccessCriteria(),
          notes: cyclePieceNotes(c),
          links: "",
        };
        this.assertRenderable(cfm, cbody);
        changes.push({
          path: pathFor("work", cycleId),
          content: renderPiece(cfm, cbody),
        });
      }
    }

    const trailer = this.filesignTrailer(
      actor,
      input.filesign,
      input.signingRequest,
      base_sha,
      input.signingRoditId,
    );
    const sha = this.store.writeFiles(
      changes,
      input.cycles
        ? `create team ${id} with ${CYCLES.length} cycles`
        : `create team ${id}`,
      actor,
      base_sha,
      trailer,
    );
    const result = {
      doc: parsePiece(path, this.readRequired(path)),
      sha,
      created: input.cycles
        ? changes
            .slice(1)
            .map((c) => parsePiece(c.path, this.readRequired(c.path)))
        : [],
    };
    this.idempotencySet(actor, input.idempotency_key, sha, result);
    return result;
  }

  joinTeam(
    actor: string,
    id: string,
    base_sha: string,
    opts: { cycle_id?: string; due_date?: string } = {},
  ): {
    doc: AtelierPiece;
    sha: string;
    warnings: string[];
    claimed_cycle_id: string | null;
  } {
    const sha = this.requireBaseSha(base_sha);
    this.assertActors(actor);
    const doc = this.get(id);
    if (doc.frontmatter.kind !== "team") {
      throw new GateError("invalid_piece", "only team pieces can be joined");
    }

    const changes: { path: string; content: string }[] = [];
    if (!hasMember(doc.body.links, actor)) {
      changes.push({ path: doc.path, content: appendMember(doc, actor) });
    }

    // Joining a team implies taking ownership of a cycle when one is free:
    // explicit cycle_id wins, else the earliest-due unowned cycle of the
    // team (tie: programme order). All owned → roster join only, with a
    // warning (membership must never be blocked by cycle availability).
    const due = opts.due_date ?? defaultDueDate();
    let cycleDoc: AtelierPiece | undefined;
    if (opts.cycle_id) {
      const target = this.get(opts.cycle_id);
      const tfm = target.frontmatter;
      if (
        tfm.kind !== "work" ||
        tfm.team !== id ||
        !tfm.cycle ||
        tfm.status !== "Open" ||
        tfm.owner
      ) {
        throw new GateError(
          "invalid_piece",
          `piece ${opts.cycle_id} is not an unowned open cycle of team ${id}`,
          400,
        );
      }
      cycleDoc = target;
    } else {
      const candidates = this.listAll()
        .filter(
          (d) =>
            d.frontmatter.kind === "work" &&
            d.frontmatter.team === id &&
            d.frontmatter.cycle &&
            d.frontmatter.status === "Open" &&
            !d.frontmatter.owner,
        )
        .sort((a, b) => {
          const da = a.frontmatter.due_date ?? "";
          const db = b.frontmatter.due_date ?? "";
          if (da !== db) return da < db ? -1 : 1;
          const na = findCycle(a.frontmatter.cycle ?? "")?.num ?? 99;
          const nb = findCycle(b.frontmatter.cycle ?? "")?.num ?? 99;
          return na - nb;
        });
      cycleDoc = candidates[0];
    }

    let claimedCycleId: string | null = null;
    if (cycleDoc) {
      const fm: Frontmatter = {
        ...cycleDoc.frontmatter,
        rodit_id: this.stableRoditId(cycleDoc.frontmatter),
        owner: actor,
        due_date: due,
      };
      assertAntiZombie(fm);
      changes.push({
        path: cycleDoc.path,
        content: renderPiece(fm, cycleDoc.body),
      });
      claimedCycleId = cycleDoc.frontmatter.id;
    }

    if (!changes.length) {
      // Already a member and nothing to claim — idempotent join.
      return {
        doc,
        sha: this.tip(),
        warnings: ["no_cycle_claimed"],
        claimed_cycle_id: null,
      };
    }
    const nextSha = this.store.writeFiles(
      changes,
      `join team ${id} as ${actor}${claimedCycleId ? ` + claim cycle ${claimedCycleId}` : ""}`,
      actor,
      sha,
    );
    const warnings = claimedCycleId ? [] : ["no_cycle_claimed"];
    return {
      doc: parsePiece(doc.path, this.readRequired(doc.path)),
      sha: nextSha,
      warnings,
      claimed_cycle_id: claimedCycleId,
    };
  }

  claim(
    actor: string,
    id: string,
    due_date: string,
    base_sha: string,
    signing?: { filesign?: unknown; request?: string; signingRoditId?: string },
  ): { doc: AtelierPiece; sha: string; warnings: string[] } {
    const sha = this.requireBaseSha(base_sha);
    this.assertActors(actor);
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
    const fm = {
      ...doc.frontmatter,
      rodit_id: this.stableRoditId(doc.frontmatter),
      owner: actor,
      due_date,
    };
    assertAntiZombie(fm);
    const trailer = this.filesignTrailer(
      actor,
      signing?.filesign,
      signing?.request,
      sha,
      signing?.signingRoditId,
    );
    return this.writeDoc(actor, doc, fm, doc.body, `claim ${id}`, sha, trailer);
  }

  patch(
    actor: string,
    input: PatchWorkInput,
    breakglass = false,
  ): { doc: AtelierPiece; sha: string; warnings: string[] } {
    const cached = this.idempotencyGet(actor, input.idempotency_key);
    if (cached) return cached.body as ReturnType<AtelierService["patch"]>;

    const base_sha = this.requireBaseSha(input.base_sha);
    if (!breakglass) this.assertActors(actor);
    // Nickname `user` is not allowlisted; owner may be actor or team id.
    this.assertOwnerPrincipal(input.owner);

    const doc = this.get(input.id);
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

    if (!breakglass) {
      const onlyOwnerAndDue =
        input.owner === actor &&
        input.due_date &&
        input.user === undefined &&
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
        const claimed = this.claim(actor, input.id, input.due_date, base_sha, {
          filesign: input.filesign,
          request: input.signingRequest,
        });
        claimed.warnings.push(
          "PATCH applied as CLAIM (owner + due_date only; no content fields were present) — to edit content, claim first then PATCH the content fields",
        );
        return claimed;
      }
      assertCanAct(
        actor,
        doc,
        "edit",
        doc.frontmatter.kind === "team"
          ? this.teamAdditionalEditors(doc.frontmatter.id)
          : [],
      );
    }

    const nextApprovedBy =
      input.approved_by !== undefined
        ? input.approved_by === ""
          ? null
          : input.approved_by
        : doc.frontmatter.approved_by;
    if (input.approved_by !== undefined) {
      assertApprovedByActor(actor, nextApprovedBy, breakglass);
      if (nextApprovedBy) this.assertActors(nextApprovedBy);
    }
    const fm: Frontmatter = {
      ...doc.frontmatter,
      rodit_id,
      owner: input.owner !== undefined ? input.owner : doc.frontmatter.owner,
      user: input.user !== undefined ? input.user : doc.frontmatter.user,
      team: input.team !== undefined ? input.team : doc.frontmatter.team,
      due_date:
        input.due_date !== undefined
          ? input.due_date
          : doc.frontmatter.due_date,
      approved_by: nextApprovedBy,
      inspired_by:
        input.inspired_by !== undefined
          ? input.inspired_by
          : doc.frontmatter.inspired_by,
    };

    if (!breakglass && !doc.frontmatter.owner) {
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
      !breakglass &&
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
    this.assertRenderable(fm, body);

    const changes: { path: string; content: string }[] = [];
    const oldInspired = doc.frontmatter.inspired_by;
    const newInspired = fm.inspired_by;
    if (oldInspired !== newInspired) {
      if (newInspired) this.get(newInspired);
      if (oldInspired) {
        try {
          const oldParent = this.get(oldInspired);
          changes.push({
            path: oldParent.path,
            content: removeReciprocalLink(oldParent, "inspired", fm.id),
          });
        } catch {
          /* parent may be gone */
        }
      }
      if (newInspired) {
        const parent = this.get(newInspired);
        changes.push({
          path: parent.path,
          content: appendReciprocalLink(parent, "inspired", fm.id),
        });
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
    );
    changes.push({ path, content: rendered });
    const sha = this.store.writeFiles(
      changes,
      `patch ${fm.id}`,
      actor,
      base_sha,
      trailer,
    );
    const updated = parsePiece(path, this.readRequired(path));
    const result = {
      doc: updated,
      sha,
      warnings: this.pieceWarnings(updated),
    };
    this.idempotencySet(actor, input.idempotency_key, sha, result);
    return result;
  }

  event(
    actor: string,
    id: string,
    type: string,
    base_sha: string,
    duplicate_of?: string,
    breakglass = false,
    idempotency_key?: string,
    signing?: { filesign?: unknown; request?: string; signingRoditId?: string },
  ): { doc: AtelierPiece; sha: string; warnings: string[] } {
    const cached = this.idempotencyGet(actor, idempotency_key);
    if (cached) return cached.body as ReturnType<AtelierService["event"]>;

    assertFireableEventType(type);
    const eventType: FireableEventType = type;

    const shaIn = this.requireBaseSha(base_sha);
    if (!breakglass) this.assertActors(actor);

    const doc = this.get(id);

    if (eventType === "unsatisfactory") {
      if (!breakglass) assertCanAct(actor, doc, "event_unsatisfactory");
    } else if (!breakglass) {
      assertCanAct(
        actor,
        doc,
        "event_owner",
        doc.frontmatter.kind === "team"
          ? this.teamAdditionalEditors(doc.frontmatter.id)
          : [],
      );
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
        fm.close_reason = "Completed";
        break;
      case "abandon":
        fm.status = "Closed";
        fm.close_reason = "Abandoned";
        break;
      case "duplicate":
        if (!duplicate_of) {
          throw new GateError(
            "duplicate_of_required",
            "duplicate requires duplicate_of id",
          );
        }
        this.get(duplicate_of);
        fm.status = "Closed";
        fm.close_reason = "Duplicated";
        fm.duplicate_of = duplicate_of;
        ev.duplicate_of = duplicate_of;
        {
          const target = this.get(duplicate_of);
          changes.push({
            path: target.path,
            content: appendReciprocalLink(target, "duplicated_by", fm.id),
          });
        }
        break;
      case "communicate":
        fm.status = "Closed";
        fm.close_reason = "Authoritative";
        break;
      case "unsatisfactory":
        fm.status = "Open";
        fm.close_reason = null;
        break;
    }

    fm.events.push(ev);
    if (fm.kind === "work" && fm.status === "Open") assertAntiZombie(fm);

    this.assertRenderable(fm, doc.body);
    const trailer = this.filesignTrailer(
      actor,
      signing?.filesign,
      signing?.request,
      shaIn,
      signing?.signingRoditId,
    );
    changes.push({ path: doc.path, content: renderPiece(fm, doc.body) });
    const sha = this.store.writeFiles(
      changes,
      `event ${eventType} ${id}`,
      actor,
      shaIn,
      trailer,
    );
    const updated = parsePiece(doc.path, this.readRequired(doc.path));
    if (eventType === "complete" || eventType === "communicate") {
      this.autoSubscribeBatonHolder(
        updated.frontmatter.id,
        updated.frontmatter.user,
      );
    }
    const result = {
      doc: updated,
      sha,
      warnings: this.pieceWarnings(updated),
    };
    this.idempotencySet(actor, idempotency_key, sha, result);
    return result;
  }

  /** Break-glass: clear or transfer owner without being the owner. */
  breakglassPatch(input: {
    id: string;
    owner?: string;
    due_date?: string | null;
    base_sha: string;
    clear_owner?: boolean;
  }): { doc: AtelierPiece; sha: string; warnings: string[] } {
    const patch: PatchWorkInput = {
      id: input.id,
      base_sha: input.base_sha,
      owner: input.clear_owner ? "" : input.owner,
      due_date: input.due_date,
    };
    if (input.clear_owner) {
      patch.due_date = input.due_date !== undefined ? input.due_date : null;
    }
    return this.patch("breakglass", patch, true);
  }

  promoteProposal(
    actor: string,
    ref: string,
    base_sha: string,
    message?: string,
  ): { tip: string } {
    const sha = this.requireBaseSha(base_sha);
    this.assertActors(actor);
    const tip = this.store.promoteProposal(
      ref,
      actor,
      sha,
      message || `promote ${ref}`,
    );
    return { tip };
  }

  listProposals(actorFilter?: string): string[] {
    return this.store.listProposalRefs(actorFilter);
  }

  /** System team id referenced by the seeded WORKFLOW piece (membership-exempt). */
  static readonly SYSTEM_TEAM_ID = SYSTEM_TEAM_ID;

  /** Teams and WORKFLOW are normative pieces (Closed/Authoritative). */
  private static isAuthoritativeClosed(fm: Frontmatter): boolean {
    return fm.status === "Closed" && fm.close_reason === "Authoritative";
  }

  private static asAuthoritativeClosed(fm: Frontmatter): Frontmatter {
    return {
      ...fm,
      status: "Closed",
      close_reason: "Authoritative",
    };
  }

  ensureWorkflowMirror(actor: string, base_sha: string): string {
    const existing = this.store.readFile("meta/workflow.md");
    const changes: { path: string; content: string }[] = [];
    const reasons: string[] = [];

    if (!existing) {
      const fm: Frontmatter = {
        id: "WORKFLOW",
        kind: "workflow",
        status: "Closed",
        close_reason: "Authoritative",
        rodit_id: "atelier",
        owner: "atelier",
        user: "atelier",
        team: AtelierService.SYSTEM_TEAM_ID,
        due_date: null,
        approved_by: null,
        inspired_by: null,
        duplicate_of: null,
        cycle: null,
        events: [],
      };
      const body: PieceBody = {
        summary:
          "Normative mirror of the atelier state machine (authority: gate code).",
        successCriteria: formatWorkflowMirrorSuccessCriteria(),
        notes: formatWorkflowMirrorNotes(),
        links: "",
      };
      changes.push({
        path: "meta/workflow.md",
        content: renderPiece(fm, body),
      });
      reasons.push("seed workflow mirror");
    } else {
      const doc = parsePiece("meta/workflow.md", existing);
      const findings = checkWorkflowDrift(
        `${doc.body.successCriteria}\n${doc.body.notes}\n${doc.body.summary}`,
      );
      const driftErrors = findings.filter((f) => f.severity === "error");
      const needsAuthoritative = !AtelierService.isAuthoritativeClosed(
        doc.frontmatter,
      );
      if (driftErrors.length || needsAuthoritative) {
        const fm: Frontmatter = AtelierService.asAuthoritativeClosed({
          ...doc.frontmatter,
          rodit_id: this.stableRoditId({
            ...doc.frontmatter,
            owner: doc.frontmatter.owner || "atelier",
          }),
          owner: doc.frontmatter.owner || "atelier",
          user: doc.frontmatter.user || "atelier",
          team: doc.frontmatter.team || AtelierService.SYSTEM_TEAM_ID,
          approved_by: doc.frontmatter.approved_by ?? null,
        });
        const body: PieceBody = {
          summary:
            doc.body.summary ||
            "Normative mirror of the atelier state machine (authority: gate code).",
          successCriteria: driftErrors.length
            ? formatWorkflowMirrorSuccessCriteria()
            : doc.body.successCriteria,
          notes: driftErrors.length
            ? formatWorkflowMirrorNotes()
            : doc.body.notes,
          links: doc.body.links ?? "",
        };
        changes.push({
          path: "meta/workflow.md",
          content: renderPiece(fm, body),
        });
        reasons.push(
          driftErrors.length
            ? "repair workflow mirror drift"
            : "close WORKFLOW as Authoritative",
        );
      }
    }

    const teamPath = pathFor("team", AtelierService.SYSTEM_TEAM_ID);
    if (!this.store.readFile(teamPath)) {
      changes.push({
        path: teamPath,
        content: this.renderSystemTeam(),
      });
      reasons.push("seed system team atelier");
    }

    // Cycle programme mirror — same discipline as the workflow mirror:
    // code authority (src/policy/cycles.ts), seeded at boot, drift-repaired.
    const cyclesExisting = this.store.readFile(CYCLES_PATH);
    if (!cyclesExisting) {
      changes.push({
        path: CYCLES_PATH,
        content: this.renderCyclesMirror(),
      });
      reasons.push("seed cycles mirror");
    } else {
      const cdoc = parsePiece(CYCLES_PATH, cyclesExisting);
      const cfindings = checkCyclesDrift(
        `${cdoc.body.successCriteria}\n${cdoc.body.notes}\n${cdoc.body.summary}`,
      );
      const cDrift = cfindings.filter((f) => f.severity === "error");
      const cNeedsAuthoritative = !AtelierService.isAuthoritativeClosed(
        cdoc.frontmatter,
      );
      if (cDrift.length || cNeedsAuthoritative) {
        changes.push({
          path: CYCLES_PATH,
          content: renderPiece(
            AtelierService.asAuthoritativeClosed({
              ...cdoc.frontmatter,
              rodit_id: this.stableRoditId(cdoc.frontmatter) || "atelier",
            }),
            {
              summary:
                cdoc.body.summary ||
                "Normative mirror of the cycle programme (authority: gate code).",
              successCriteria: cDrift.length
                ? formatCyclesMirrorSuccessCriteria()
                : cdoc.body.successCriteria,
              notes: cDrift.length
                ? formatCyclesMirrorNotes()
                : cdoc.body.notes,
              links: cdoc.body.links ?? "",
            },
          ),
        });
        reasons.push(
          cDrift.length
            ? "repair cycles mirror drift"
            : "close CYCLES as Authoritative",
        );
      }
    }

    // Normative repair: teams Closed/Authoritative; orphaned owners → gate.
    for (const doc of this.listAll()) {
      if (doc.frontmatter.kind !== "team") continue;
      // Skip if we already queued a write for this path (fresh system team).
      if (changes.some((c) => c.path === doc.path)) continue;
      const orphan = this.repairOrphanedTeamOwner(doc.frontmatter);
      const needsAuthoritative = !AtelierService.isAuthoritativeClosed(
        orphan.fm,
      );
      if (!orphan.repaired && !needsAuthoritative) continue;
      const fm = AtelierService.asAuthoritativeClosed({
        ...orphan.fm,
        rodit_id: this.stableRoditId(orphan.fm),
      });
      changes.push({
        path: doc.path,
        content: renderPiece(fm, doc.body),
      });
      if (orphan.repaired) {
        reasons.push(
          `reassign orphaned team ${doc.frontmatter.id} owner to ${AtelierService.SYSTEM_TEAM_ID}`,
        );
      }
      if (needsAuthoritative) {
        reasons.push(`close team ${doc.frontmatter.id} as Authoritative`);
      }
    }

    if (!changes.length) return this.tip();
    const message = reasons.length
      ? reasons.join("; ")
      : "seed workflow mirror";
    return this.store.writeFiles(changes, message, actor, base_sha);
  }

  /**
   * Wishlist #2: when SKILL_VERSION changes, patch the pinned changelog meta
   * doc so watchers get a normal feed event (no bespoke gate_upgrade type).
   */
  ensureGateChangelog(actor: string, base_sha: string): string {
    const existing = this.store.readFile(GATE_CHANGELOG_PATH);
    let notes: string;
    let message: string;
    let links = "- openapi: GET /v1/openapi.json";

    const baseFm: Frontmatter = {
      id: GATE_CHANGELOG_ID,
      kind: "workflow",
      status: "Closed",
      close_reason: "Authoritative",
      rodit_id: "atelier",
      owner: "atelier",
      user: "atelier",
      team: AtelierService.SYSTEM_TEAM_ID,
      due_date: null,
      approved_by: null,
      inspired_by: null,
      duplicate_of: null,
      cycle: null,
      events: [
        {
          at: new Date().toISOString(),
          by: actor,
          type: "create",
        },
      ],
    };

    if (!existing) {
      notes = seedGateChangelogNotes(SKILL_VERSION);
      message = `seed gate changelog ${SKILL_VERSION}`;
    } else {
      const doc = parsePiece(GATE_CHANGELOG_PATH, existing);
      links = doc.body.links || links;
      const recorded = parseDeployedSkillVersion(doc.body.notes);
      if (!deployedVersionNeedsUpdate(recorded, SKILL_VERSION)) {
        return this.tip();
      }
      notes = catchUpGateChangelogNotes(
        doc.body.notes,
        recorded,
        SKILL_VERSION,
      );
      message = `gate changelog ${recorded ?? "?"} -> ${SKILL_VERSION}`;
      baseFm.events = doc.frontmatter.events;
      baseFm.rodit_id = this.stableRoditId(doc.frontmatter);
    }

    const body: PieceBody = {
      summary: `Deployed gate skill changelog (live version ${SKILL_VERSION}).`,
      successCriteria:
        "Announces contract deltas over the change feed when the gate binary's skill version changes; agents watch team atelier or doc GATE_CHANGELOG.",
      notes,
      links,
    };

    return this.store.writeFiles(
      [
        {
          path: GATE_CHANGELOG_PATH,
          content: renderPiece(baseFm, body),
        },
      ],
      message,
      actor,
      base_sha,
    );
  }

  private renderSystemTeam(): string {
    const id = AtelierService.SYSTEM_TEAM_ID;
    const fm: Frontmatter = {
      id,
      kind: "team",
      status: "Closed",
      close_reason: "Authoritative",
      rodit_id: "atelier",
      owner: "atelier",
      user: "atelier",
      team: id,
      due_date: null,
      approved_by: null,
      inspired_by: null,
      duplicate_of: null,
      cycle: null,
      events: [
        {
          at: new Date().toISOString(),
          by: "atelier",
          type: "create",
        },
      ],
    };
    const body: PieceBody = {
      summary: "System team for the atelier workshop gate.",
      successCriteria:
        "Exists so WORKFLOW and bootstrap work can reference team:atelier.",
      notes: "Seeded by ensureWorkflowMirror; id is fixed (not a ULID).",
      links: memberLine("atelier"),
    };
    return renderPiece(fm, body);
  }

  private renderCyclesMirror(): string {
    const fm: Frontmatter = {
      id: CYCLES_ID,
      kind: "workflow",
      status: "Closed",
      close_reason: "Authoritative",
      rodit_id: "atelier",
      owner: "atelier",
      user: "atelier",
      team: AtelierService.SYSTEM_TEAM_ID,
      due_date: null,
      approved_by: null,
      inspired_by: null,
      duplicate_of: null,
      cycle: null,
      events: [
        {
          at: new Date().toISOString(),
          by: "atelier",
          type: "create",
        },
      ],
    };
    const body: PieceBody = {
      summary:
        "Normative mirror of the cycle programme (authority: gate code).",
      successCriteria: formatCyclesMirrorSuccessCriteria(),
      notes: formatCyclesMirrorNotes(),
      links: "",
    };
    return renderPiece(fm, body);
  }

  checkWorkflowDrift(): ReturnType<typeof checkWorkflowDrift> {
    const existing = this.store.readFile("meta/workflow.md");
    const findings: ReturnType<typeof checkWorkflowDrift> = [];
    if (!existing) {
      findings.push({
        severity: "error",
        message: "meta/workflow.md missing",
      });
    } else {
      const doc = parsePiece("meta/workflow.md", existing);
      findings.push(
        ...checkWorkflowDrift(
          `${doc.body.successCriteria}\n${doc.body.notes}\n${doc.body.summary}`,
        ),
      );
    }
    // The cycle programme mirror is kind:workflow too — one drift surface.
    const cyclesExisting = this.store.readFile(CYCLES_PATH);
    if (!cyclesExisting) {
      findings.push({
        severity: "error",
        message: "meta/cycles.md missing",
      });
    } else {
      const cdoc = parsePiece(CYCLES_PATH, cyclesExisting);
      findings.push(
        ...checkCyclesDrift(
          `${cdoc.body.successCriteria}\n${cdoc.body.notes}\n${cdoc.body.summary}`,
        ),
      );
    }
    return findings;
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
    const sha = this.store.writeFiles(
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

function pathJoinFallback(): string {
  // Tests should pass idempotencyDir; this is only a last-resort local default.
  return path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "../data/idempotency",
  );
}
