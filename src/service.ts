import path from "node:path";
import { fileURLToPath } from "node:url";
import { ulid } from "ulid";
import type { AuthConfig } from "./auth/users.js";
import { assertKnownActor } from "./auth/users.js";
import { appendReciprocalLink, removeReciprocalLink } from "./docs/links.js";
import { parseDocument, pathFor, renderDocument } from "./docs/parse.js";
import type { RepoStore } from "./git/types.js";
import {
  assertAntiZombie,
  assertCanAct,
  assertWorkRequiredFields,
  closedEditWarning,
  isActive,
  isBacklog,
  isOverdue,
  isPlannedBacklog,
  isUnplannedBacklog,
  overdueWarning,
  sortByDueDateAsc,
} from "./policy/rules.js";
import {
  checkWorkflowDrift,
  formatWorkflowMirrorNotes,
  formatWorkflowMirrorSuccessCriteria,
} from "./policy/workflow.js";
import { IdempotencyStore } from "./store/idempotency.js";
import {
  type AtelierDocument,
  type AtelierEvent,
  type DocumentBody,
  type EventType,
  type Frontmatter,
  GateError,
} from "./types.js";

export type ServiceOptions = {
  requireBaseSha?: boolean;
  auth?: AuthConfig;
  /** Bootstrap: allow creating work before any team exists when true. */
  allowMissingTeamBootstrap?: boolean;
  /** Durable idempotency directory on the data mount. */
  idempotencyDir?: string;
};

export type CreateWorkInput = {
  user: string;
  team: string;
  owner?: string;
  due_date?: string | null;
  inspired_by?: string | null;
  summary: string;
  successCriteria: string;
  notes?: string;
  links?: string;
  base_sha: string;
  idempotency_key?: string;
};

export type PatchWorkInput = {
  id: string;
  base_sha: string;
  owner?: string;
  user?: string;
  team?: string;
  due_date?: string | null;
  inspired_by?: string | null;
  summary?: string;
  successCriteria?: string;
  notes?: string;
  links?: string;
  idempotency_key?: string;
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

  requireBaseSha(baseSha: string | undefined): string {
    const sha = baseSha ?? "";
    if (this.opts.requireBaseSha && !sha) {
      throw new GateError(
        "cas_required",
        "base_sha is required (empty-sha skip is development-only; set ATELIER_REQUIRE_BASE_SHA=false)",
        400,
      );
    }
    return sha;
  }

  listAll(): AtelierDocument[] {
    const docs: AtelierDocument[] = [];
    for (const p of this.store.listMarkdownFiles()) {
      const raw = this.store.readFile(p);
      if (!raw) continue;
      try {
        docs.push(parseDocument(p, raw));
      } catch {
        /* skip invalid during list */
      }
    }
    return docs;
  }

  get(id: string): AtelierDocument {
    const doc = this.listAll().find((d) => d.frontmatter.id === id);
    if (!doc) throw new GateError("not_found", `document ${id} not found`, 404);
    return doc;
  }

  docWarnings(doc: AtelierDocument): string[] {
    return [
      ...closedEditWarning(doc.frontmatter),
      ...overdueWarning(doc.frontmatter),
    ];
  }

  history(
    idOrPath: string,
    limit = 20,
  ): {
    path: string;
    events: AtelierDocument["frontmatter"]["events"];
    commits: ReturnType<RepoStore["pathHistory"]>;
  } {
    let doc: AtelierDocument | undefined;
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
      | "by-owner"
      | "by-team",
    filter?: string,
  ): AtelierDocument[] | Record<string, AtelierDocument[]> {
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
      case "by-owner": {
        const grouped: Record<string, AtelierDocument[]> = {};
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
        if (!filter)
          throw new GateError("invalid_document", "team id required");
        return sortByDueDateAsc(
          work.filter((d) => d.frontmatter.team === filter),
        );
      }
      default:
        throw new GateError("not_found", "unknown view", 404);
    }
  }

  private assertTeamExists(teamId: string): void {
    if (!teamId) {
      throw new GateError("invalid_document", "team is required");
    }
    const teams = this.listAll().filter((d) => d.frontmatter.kind === "team");
    if (teams.length === 0 && this.opts.allowMissingTeamBootstrap) return;
    const found = teams.find((d) => d.frontmatter.id === teamId);
    if (!found) {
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
    doc: AtelierDocument;
    sha: string;
    warnings: string[];
  } {
    const cached = this.idempotencyGet(actor, input.idempotency_key);
    if (cached) return cached.body as ReturnType<AtelierService["createWork"]>;

    const base_sha = this.requireBaseSha(input.base_sha);
    this.assertActors(actor, input.user, input.owner);
    this.assertTeamExists(input.team);

    const id = ulid();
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
      owner,
      user: input.user,
      team: input.team,
      due_date: input.due_date ?? null,
      inspired_by: input.inspired_by ?? null,
      duplicate_of: null,
      events: [{ at: now, by: actor, type: "create" }],
    };
    assertWorkRequiredFields(fm);
    assertAntiZombie(fm);
    if (fm.inspired_by) this.get(fm.inspired_by);

    const body: DocumentBody = {
      summary: input.summary,
      successCriteria: input.successCriteria,
      notes: input.notes ?? "",
      links: input.links ?? "",
    };
    if (!body.successCriteria.trim()) {
      throw new GateError("invalid_document", "Success Criteria required");
    }

    const path = pathFor("work", id);
    const changes: { path: string; content: string }[] = [
      { path, content: renderDocument(fm, body) },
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
    );
    const doc = parseDocument(path, this.readRequired(path));
    const result = {
      doc,
      sha,
      warnings: [...overdueWarning(doc.frontmatter)],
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
    },
  ): { doc: AtelierDocument; sha: string } {
    const cached = this.idempotencyGet(actor, input.idempotency_key);
    if (cached) return cached.body as ReturnType<AtelierService["createTeam"]>;

    const base_sha = this.requireBaseSha(input.base_sha);
    this.assertActors(actor, input.user, input.owner);

    const id = ulid();
    const owner = input.owner ?? actor;
    this.assertActors(owner);
    const fm: Frontmatter = {
      id,
      kind: "team",
      status: "Open",
      close_reason: null,
      owner,
      user: input.user,
      team: id,
      due_date: null,
      inspired_by: null,
      duplicate_of: null,
      events: [{ at: new Date().toISOString(), by: actor, type: "create" }],
    };
    const body: DocumentBody = {
      summary: input.summary || input.name,
      successCriteria: input.successCriteria,
      notes: "",
      links: "",
    };
    const path = pathFor("team", id);
    const raw = renderDocument(fm, body);
    const sha = this.store.writeFiles(
      [{ path, content: raw }],
      `create team ${id}`,
      actor,
      base_sha,
    );
    const result = {
      doc: parseDocument(path, this.readRequired(path)),
      sha,
    };
    this.idempotencySet(actor, input.idempotency_key, sha, result);
    return result;
  }

  claim(
    actor: string,
    id: string,
    due_date: string,
    base_sha: string,
  ): { doc: AtelierDocument; sha: string; warnings: string[] } {
    const sha = this.requireBaseSha(base_sha);
    this.assertActors(actor);
    const doc = this.get(id);
    assertCanAct(actor, doc, "claim_self");
    if (doc.frontmatter.kind !== "work") {
      throw new GateError(
        "invalid_document",
        "only work docs are claimed this way",
      );
    }
    const fm = { ...doc.frontmatter, owner: actor, due_date };
    assertAntiZombie(fm);
    return this.writeDoc(actor, doc, fm, doc.body, `claim ${id}`, sha);
  }

  patch(
    actor: string,
    input: PatchWorkInput,
    breakglass = false,
  ): { doc: AtelierDocument; sha: string; warnings: string[] } {
    const cached = this.idempotencyGet(actor, input.idempotency_key);
    if (cached) return cached.body as ReturnType<AtelierService["patch"]>;

    const base_sha = this.requireBaseSha(input.base_sha);
    if (!breakglass) this.assertActors(actor);
    this.assertActors(input.owner, input.user);

    const doc = this.get(input.id);
    if (!breakglass) {
      if (!doc.frontmatter.owner) {
        const onlyOwnerAndDue =
          input.owner === actor &&
          input.due_date &&
          input.user === undefined &&
          input.team === undefined &&
          input.inspired_by === undefined &&
          input.summary === undefined &&
          input.successCriteria === undefined &&
          input.notes === undefined &&
          input.links === undefined;
        if (onlyOwnerAndDue && input.due_date) {
          return this.claim(actor, input.id, input.due_date, base_sha);
        }
        assertCanAct(actor, doc, "edit");
      } else {
        assertCanAct(actor, doc, "edit");
      }
    }

    const fm: Frontmatter = {
      ...doc.frontmatter,
      owner: input.owner !== undefined ? input.owner : doc.frontmatter.owner,
      user: input.user !== undefined ? input.user : doc.frontmatter.user,
      team: input.team !== undefined ? input.team : doc.frontmatter.team,
      due_date:
        input.due_date !== undefined
          ? input.due_date
          : doc.frontmatter.due_date,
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

    if (fm.kind === "work") {
      assertWorkRequiredFields(fm);
      assertAntiZombie(fm);
    }

    const body: DocumentBody = {
      summary: input.summary ?? doc.body.summary,
      successCriteria: input.successCriteria ?? doc.body.successCriteria,
      notes: input.notes ?? doc.body.notes,
      links: input.links ?? doc.body.links,
    };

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
    changes.push({ path, content: renderDocument(fm, body) });
    const sha = this.store.writeFiles(
      changes,
      `patch ${fm.id}`,
      actor,
      base_sha,
    );
    const updated = parseDocument(path, this.readRequired(path));
    const result = {
      doc: updated,
      sha,
      warnings: this.docWarnings(updated),
    };
    this.idempotencySet(actor, input.idempotency_key, sha, result);
    return result;
  }

  event(
    actor: string,
    id: string,
    type: Exclude<EventType, "create">,
    base_sha: string,
    duplicate_of?: string,
    breakglass = false,
    idempotency_key?: string,
  ): { doc: AtelierDocument; sha: string; warnings: string[] } {
    const cached = this.idempotencyGet(actor, idempotency_key);
    if (cached) return cached.body as ReturnType<AtelierService["event"]>;

    const shaIn = this.requireBaseSha(base_sha);
    if (!breakglass) this.assertActors(actor);

    const doc = this.get(id);
    if (doc.frontmatter.kind !== "work") {
      throw new GateError("invalid_event", "events apply to work docs");
    }

    if (type === "unsatisfactory") {
      if (!breakglass) assertCanAct(actor, doc, "event_unsatisfactory");
      if (
        doc.frontmatter.status !== "Closed" ||
        doc.frontmatter.close_reason !== "Completed"
      ) {
        throw new GateError(
          "invalid_event",
          "unsatisfactory only from Closed/Completed",
        );
      }
    } else {
      if (!breakglass) assertCanAct(actor, doc, "event_owner");
      if (doc.frontmatter.status !== "Open") {
        throw new GateError("invalid_event", `${type} requires Open status`);
      }
    }

    const fm: Frontmatter = {
      ...doc.frontmatter,
      events: [...doc.frontmatter.events],
    };
    const ev: AtelierEvent = {
      at: new Date().toISOString(),
      by: actor,
      type,
    };

    const changes: { path: string; content: string }[] = [];

    switch (type) {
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
      case "unsatisfactory":
        fm.status = "Open";
        fm.close_reason = null;
        break;
    }

    fm.events.push(ev);
    if (fm.kind === "work" && fm.status === "Open") assertAntiZombie(fm);

    changes.push({ path: doc.path, content: renderDocument(fm, doc.body) });
    const sha = this.store.writeFiles(
      changes,
      `event ${type} ${id}`,
      actor,
      shaIn,
    );
    const updated = parseDocument(doc.path, this.readRequired(doc.path));
    const result = {
      doc: updated,
      sha,
      warnings: this.docWarnings(updated),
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
  }): { doc: AtelierDocument; sha: string; warnings: string[] } {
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

  ensureWorkflowMirror(actor: string, base_sha: string): string {
    const existing = this.store.readFile("meta/workflow.md");
    if (existing) {
      this.assertWorkflowNoDrift(existing);
      return this.tip();
    }
    const fm: Frontmatter = {
      id: "WORKFLOW",
      kind: "workflow",
      status: "Open",
      close_reason: null,
      owner: "atelier",
      user: "atelier",
      team: "atelier",
      due_date: null,
      inspired_by: null,
      duplicate_of: null,
      events: [],
    };
    const body: DocumentBody = {
      summary:
        "Normative mirror of the atelier state machine (authority: gate code).",
      successCriteria: formatWorkflowMirrorSuccessCriteria(),
      notes: formatWorkflowMirrorNotes(),
      links: "",
    };
    const raw = renderDocument(fm, body);
    return this.store.writeFiles(
      [{ path: "meta/workflow.md", content: raw }],
      "seed workflow mirror",
      actor,
      base_sha,
    );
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
    const doc = parseDocument("meta/workflow.md", existing);
    return checkWorkflowDrift(
      `${doc.body.successCriteria}\n${doc.body.notes}\n${doc.body.summary}`,
    );
  }

  private assertWorkflowNoDrift(raw: string): void {
    const doc = parseDocument("meta/workflow.md", raw);
    const findings = checkWorkflowDrift(
      `${doc.body.successCriteria}\n${doc.body.notes}\n${doc.body.summary}`,
    );
    const errors = findings.filter((f) => f.severity === "error");
    if (errors.length) {
      throw new GateError(
        "workflow_drift",
        errors.map((e) => e.message).join("; "),
        409,
      );
    }
  }

  private writeDoc(
    actor: string,
    doc: AtelierDocument,
    fm: Frontmatter,
    body: DocumentBody,
    message: string,
    base_sha: string,
  ): { doc: AtelierDocument; sha: string; warnings: string[] } {
    const raw = renderDocument(fm, body);
    const sha = this.store.writeFiles(
      [{ path: doc.path, content: raw }],
      message,
      actor,
      base_sha,
    );
    const updated = parseDocument(doc.path, this.readRequired(doc.path));
    return {
      doc: updated,
      sha,
      warnings: this.docWarnings(updated),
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

export function publicDoc(doc: AtelierDocument) {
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
