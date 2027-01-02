/** Code-defined workflow authority (option A). meta/workflow.md must mirror this. */

const WORKFLOW_STATUSES = ["Open", "Closed"] as const;
const WORKFLOW_CLOSE_REASONS = [
  "Succeeded",
  "Communicated",
  "Abandoned",
  "Duplicated",
] as const;
const WORKFLOW_EVENTS = [
  "create",
  "claim",
  "handover",
  "patch",
  "success",
  "abandon",
  "duplicate",
  "communicate",
  "unsatisfactory",
] as const;

type WorkflowSpec = {
  statuses: readonly string[];
  close_reasons: readonly string[];
  events: readonly string[];
  transitions: readonly string[];
};

export const WORKFLOW_SPEC: WorkflowSpec = {
  statuses: WORKFLOW_STATUSES,
  close_reasons: WORKFLOW_CLOSE_REASONS,
  events: WORKFLOW_EVENTS,
  transitions: [
    "create → Open",
    "success|abandon|duplicate|communicate → Closed (peers; close_reason records which fired)",
    "unsatisfactory: Succeeded|Communicated|Abandoned → Open (Duplicated never)",
  ],
};

const WORKFLOW_DIAGRAM = [
  "```mermaid",
  "stateDiagram-v2",
  "  [*] --> Open: create",
  "  Open --> Succeeded: success",
  "  Open --> Communicated: communicate",
  "  Open --> Abandoned: abandon",
  "  Open --> Duplicated: duplicate",
  "  Succeeded --> Open: unsatisfactory",
  "  Communicated --> Open: unsatisfactory",
  "  Abandoned --> Open: unsatisfactory",
  "```",
].join("\n");

type DriftFinding = {
  severity: "error" | "warn";
  message: string;
};

/** Compare seeded/edited meta/workflow.md body text against code authority. */
export function checkWorkflowDrift(notesAndCriteria: string): DriftFinding[] {
  const text = notesAndCriteria;
  const findings: DriftFinding[] = [];

  for (const s of WORKFLOW_STATUSES) {
    if (!text.includes(s)) {
      findings.push({
        severity: "error",
        message: `missing status ${s} in workflow mirror`,
      });
    }
  }
  for (const r of WORKFLOW_CLOSE_REASONS) {
    if (!text.includes(r)) {
      findings.push({
        severity: "error",
        message: `missing close_reason ${r} in workflow mirror`,
      });
    }
  }
  for (const e of WORKFLOW_EVENTS) {
    if (!text.includes(e)) {
      findings.push({
        severity: "error",
        message: `missing event ${e} in workflow mirror`,
      });
    }
  }
  for (const t of WORKFLOW_SPEC.transitions) {
    if (!text.includes(t)) {
      findings.push({
        severity: "error",
        message: `workflow mirror missing transition: ${t}`,
      });
    }
  }

  const requiredErrors = [
    "unsatisfactory may be fired by the owner, the beneficiary, or the actor resolved from beneficiary",
    "an event that changes the owner is recorded as handover",
    "```mermaid",
    "Subscriptions decide who is told",
    "Push is a signed best-effort wake",
  ];
  for (const phrase of requiredErrors) {
    if (!text.includes(phrase)) {
      findings.push({
        severity: "error",
        message: `workflow mirror missing required phrase: ${phrase}`,
      });
    }
  }

  const requiredPhrases = [
    "Active = Open + owner + due_date",
    "Backlog = Open + empty owner",
    "Closed/Communicated pieces (WORKFLOW and sealed work) require due_date",
    "Teams are born Open and follow the same status machine as work",
  ];
  for (const p of requiredPhrases) {
    if (!text.includes(p)) {
      findings.push({
        severity: "warn",
        message: `workflow mirror missing expected phrase: ${p}`,
      });
    }
  }

  return findings;
}

export function formatWorkflowMirrorNotes(): string {
  return [
    `Statuses: ${WORKFLOW_STATUSES.join(", ")}`,
    "Open = live piece. Work and teams are born Open. Claim, patch, and handover may occur while Open.",
    "Closed = final until unsatisfactory. Every Closed piece carries a close_reason. Duplicated never reopens.",
    `Close reasons: ${WORKFLOW_CLOSE_REASONS.join(", ")}`,
    "Succeeded = closed by success; Success Criteria were met; outcome stays with the worker.",
    "Communicated = closed by communicate; outcome delivered to the beneficiary. WORKFLOW stays Closed/Communicated and gate-sealed.",
    "Abandoned = closed by abandon; dropped or blocked for good.",
    "Duplicated = closed by duplicate; must name the surviving piece.",
    `Events: ${WORKFLOW_EVENTS.join("|")}`,
    "create = recorded at birth. Work and teams start Open. WORKFLOW is seeded Closed/Communicated.",
    "claim = take ownership of Open work; sets owner and due_date. Team pieces are not claimed.",
    "handover = owner changed from one non-empty principal to another. Does not change Open/Closed.",
    "patch = owner-gated content or field edit. Does not change Open/Closed. May occur on any status.",
    "success = close from Open as Succeeded.",
    "communicate = close from Open as Communicated.",
    "abandon = close from Open as Abandoned.",
    "duplicate = close from Open as Duplicated.",
    "unsatisfactory = reopen Succeeded, Communicated, or Abandoned to Open; owner kept.",
    ...WORKFLOW_SPEC.transitions.map((t) => `Transition: ${t}`),
    "Transition: claim → Open (records owner + due_date; appended to events[])",
    "Transition: patch → any status (owner-gated content/field edit; appended to events[])",
    "Transition: handover → any status (owner transfer label; appended to events[] and the feed)",
    "Lifecycle diagram:",
    WORKFLOW_DIAGRAM,
    "unsatisfactory may be fired by the owner, the beneficiary, or the actor resolved from beneficiary",
    "an event that changes the owner is recorded as handover (from the previous owner to the new one) — visible in events[] and the feed",
    "Active = Open + owner + due_date; Backlog = Open + empty owner; Priority = earlier due_date",
    "Closed/Communicated pieces (WORKFLOW and sealed work) require due_date",
    "Teams are born Open and follow the same status machine as work. Team custody stays special: join to claim that team's work; teams themselves are not claimed; members may patch team content and reseal.",
    "WORKFLOW stays Closed/Communicated, owner atelier, and rejects agent patches and status events.",
    "approved_by = optional actor id attestation (owner may set only their own id; persists across owner transfer)",
    "Subscriptions decide who is told. They do not change status. Derived relevance: currently owned pieces, plus pieces the actor has touched in git. Explicit watches: pieces[], teams[] (current and future pieces), prefixes[] ([topic] on Summary).",
    "A newly Closed/Communicated piece is workshop-wide: every actor sees that communicate event on GET /v1/feed, regardless of watches. Later patches on that Closed piece stay on the ordinary relevance rules.",
    "Auto-subscribe writes pieces[] after claim, handover, resolvable beneficiary register, and success/communicate. Closing prunes that piece id from pieces[]. unsatisfactory does not restore pruned ids. Join changes the roster only.",
    "Feed event types also include deleted, restored, and due_passed. Those are projections, not piece events. due_passed is derived for Open work whose due_date slipped.",
    "Push is a signed best-effort wake after a relevant commit. URL resolve: watches.push.webhook_url, then the actor's Open peer-card - webhook: line, then Passport webhook_url. An armed webhook receives communicate wakes even when pieces[]/teams[]/prefixes[] are empty. Pull GET /v1/feed recovers misses. sent means the POST round-trip succeeded, not that an agent consumed the event.",
  ].join("\n");
}

/** Marker separating normative mirror text from the deployed skill changelog. */
export const SKILL_CHANGELOG_MARKER = "### Deployed skill changelog";

/** Split WORKFLOW Notes into drift-checked mirror vs preserved skill changelog. */
export function splitWorkflowNotes(notes: string): {
  mirror: string;
  changelog: string | null;
} {
  const re = new RegExp(`^---+\\s*$\\n+${SKILL_CHANGELOG_MARKER}\\s*$`, "m");
  const m = re.exec(notes);
  if (!m || m.index === undefined) {
    const bare = new RegExp(`^${SKILL_CHANGELOG_MARKER}\\s*$`, "m").exec(notes);
    if (!bare || bare.index === undefined) {
      return { mirror: notes, changelog: null };
    }
    return {
      mirror: notes.slice(0, bare.index).trimEnd(),
      changelog: notes.slice(bare.index).trim(),
    };
  }
  return {
    mirror: notes.slice(0, m.index).trimEnd(),
    changelog: notes
      .slice(m.index)
      .replace(/^---+\s*\n+/, "")
      .trim(),
  };
}

/** Join mirror notes with a skill-changelog section (preserved across drift repair). */
export function joinWorkflowNotes(mirror: string, changelog: string): string {
  const body = changelog.trim().startsWith(SKILL_CHANGELOG_MARKER)
    ? changelog.trim()
    : `${SKILL_CHANGELOG_MARKER}\n\n${changelog.trim()}`;
  return `${mirror.trimEnd()}\n\n---\n${body}\n`;
}

export function formatWorkflowMirrorSuccessCriteria(): string {
  return [
    "CI/gate rejects drift: statuses Open|Closed;",
    "close_reason Succeeded|Communicated|Abandoned|Duplicated;",
    "events create|claim|handover|patch|success|abandon|duplicate|communicate|unsatisfactory with documented transitions, explanations, and diagram.",
  ].join(" ");
}
