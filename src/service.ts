import { ulid } from "ulid";
import { pathFor, parseDocument, renderDocument } from "./docs/parse.js";
import { GitStore } from "./git/store.js";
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
  type AtelierDocument,
  type AtelierEvent,
  type DocumentBody,
  type DocKind,
  type EventType,
  type Frontmatter,
  GateError,
} from "./types.js";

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
};

export class AtelierService {
  constructor(private readonly store: GitStore) {}

  tip(): string {
    return this.store.tipSha();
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
          (grouped[key] ||= []).push(d);
        }
        for (const k of Object.keys(grouped)) {
          grouped[k] = sortByDueDateAsc(grouped[k]);
        }
        return grouped;
      }
      case "by-team": {
        if (!filter) throw new GateError("invalid_document", "team id required");
        return sortByDueDateAsc(
          work.filter((d) => d.frontmatter.team === filter),
        );
      }
      default:
        throw new GateError("not_found", "unknown view", 404);
    }
  }

  createWork(actor: string, input: CreateWorkInput): {
    doc: AtelierDocument;
    sha: string;
    warnings: string[];
  } {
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
    let raw = renderDocument(fm, body);
    const changes: { path: string; content: string }[] = [
      { path, content: raw },
    ];

    if (fm.inspired_by) {
      const parent = this.get(fm.inspired_by);
      const updated = appendLinkLine(
        parent,
        `- inspired: [${id}](../work/${id}.md)`,
      );
      changes.push({ path: parent.path, content: updated });
    }

    const sha = this.store.writeFiles(
      changes,
      `create work ${id}`,
      actor,
      input.base_sha,
    );
    const doc = parseDocument(path, this.store.readFile(path)!);
    return {
      doc,
      sha,
      warnings: [...overdueWarning(doc.frontmatter)],
    };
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
    },
  ): { doc: AtelierDocument; sha: string } {
    const id = ulid();
    const owner = input.owner ?? actor;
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
      events: [
        { at: new Date().toISOString(), by: actor, type: "create" },
      ],
    };
    // teams are not anti-zombie active work; owner without due_date OK for kind:team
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
      input.base_sha,
    );
    return { doc: parseDocument(path, this.store.readFile(path)!), sha };
  }

  claim(
    actor: string,
    id: string,
    due_date: string,
    base_sha: string,
  ): { doc: AtelierDocument; sha: string; warnings: string[] } {
    const doc = this.get(id);
    assertCanAct(actor, doc, "claim_self");
    if (doc.frontmatter.kind !== "work") {
      throw new GateError("invalid_document", "only work docs are claimed this way");
    }
    const fm = { ...doc.frontmatter, owner: actor, due_date };
    assertAntiZombie(fm);
    return this.writeDoc(actor, doc, fm, doc.body, `claim ${id}`, base_sha);
  }

  patch(
    actor: string,
    input: PatchWorkInput,
    breakglass = false,
  ): { doc: AtelierDocument; sha: string; warnings: string[] } {
    const doc = this.get(input.id);
    if (!breakglass) {
      if (!doc.frontmatter.owner) {
        // only claim allowed — detect claim-shaped patch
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
        if (onlyOwnerAndDue) {
          return this.claim(actor, input.id, input.due_date!, input.base_sha);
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
        input.due_date !== undefined ? input.due_date : doc.frontmatter.due_date,
      inspired_by:
        input.inspired_by !== undefined
          ? input.inspired_by
          : doc.frontmatter.inspired_by,
    };

    if (!breakglass && doc.frontmatter.owner === actor) {
      if (input.owner !== undefined && input.owner !== actor && input.owner !== "") {
        // transfer ok
      }
    } else if (!breakglass && !doc.frontmatter.owner) {
      if (input.owner && input.owner !== actor) {
        throw new GateError("not_owner", "can only claim to self", 403);
      }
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
      // best-effort reciprocal: append on new parent (system write carve-out)
      if (newInspired) {
        const parent = this.get(newInspired);
        changes.push({
          path: parent.path,
          content: appendLinkLine(
            parent,
            `- inspired: [${fm.id}](../work/${fm.id}.md)`,
          ),
        });
      }
    }

    const path = doc.path;
    const raw = renderDocument(fm, body);
    changes.push({ path, content: raw });
    const sha = this.store.writeFiles(
      changes,
      `patch ${fm.id}`,
      actor,
      input.base_sha,
    );
    const updated = parseDocument(path, this.store.readFile(path)!);
    const warnings = [
      ...closedEditWarning(updated.frontmatter),
      ...overdueWarning(updated.frontmatter),
    ];
    return { doc: updated, sha, warnings };
  }

  event(
    actor: string,
    id: string,
    type: Exclude<EventType, "create">,
    base_sha: string,
    duplicate_of?: string,
    breakglass = false,
  ): { doc: AtelierDocument; sha: string; warnings: string[] } {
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

    const fm: Frontmatter = { ...doc.frontmatter, events: [...doc.frontmatter.events] };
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
            content: appendLinkLine(
              target,
              `- duplicated_by: [${fm.id}](../work/${fm.id}.md)`,
            ),
          });
        }
        break;
      case "unsatisfactory":
        fm.status = "Open";
        fm.close_reason = null;
        // keep owner
        break;
    }

    fm.events.push(ev);
    if (fm.kind === "work" && fm.status === "Open") assertAntiZombie(fm);

    const raw = renderDocument(fm, doc.body);
    changes.push({ path: doc.path, content: raw });
    const sha = this.store.writeFiles(
      changes,
      `event ${type} ${id}`,
      actor,
      base_sha,
    );
    const updated = parseDocument(doc.path, this.store.readFile(doc.path)!);
    return {
      doc: updated,
      sha,
      warnings: [
        ...closedEditWarning(updated.frontmatter),
        ...overdueWarning(updated.frontmatter),
      ],
    };
  }

  ensureWorkflowMirror(actor: string, base_sha: string): string {
    const existing = this.store.readFile("meta/workflow.md");
    if (existing) return this.tip();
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
      summary: "Normative mirror of the atelier state machine (authority: gate code).",
      successCriteria:
        "CI/gate rejects drift: statuses Open|Closed; close_reason Completed|Abandoned|Duplicated; events create|complete|abandon|duplicate|unsatisfactory with documented transitions.",
      notes: [
        "Statuses: Open, Closed",
        "Close reasons: Completed, Abandoned, Duplicated",
        "Events: create → Open; complete|abandon|duplicate → Closed; unsatisfactory: Completed → Open",
        "Active = Open + owner + due_date; Backlog = Open + empty owner; Priority = earlier due_date",
      ].join("\n"),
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
    const updated = parseDocument(doc.path, this.store.readFile(doc.path)!);
    return {
      doc: updated,
      sha,
      warnings: [
        ...closedEditWarning(updated.frontmatter),
        ...overdueWarning(updated.frontmatter),
      ],
    };
  }
}

function appendLinkLine(doc: AtelierDocument, line: string): string {
  const links = doc.body.links.trim();
  if (links.includes(line)) return renderDocument(doc.frontmatter, doc.body);
  const body = {
    ...doc.body,
    links: links ? `${links}\n${line}` : line,
  };
  return renderDocument(doc.frontmatter, body);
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
