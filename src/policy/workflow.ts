/** Code-defined workflow authority (option A). meta/workflow.md must mirror this. */

export const WORKFLOW_STATUSES = ["Open", "Closed"] as const;
export const WORKFLOW_CLOSE_REASONS = [
  "Success",
  "Authoritative",
  "Abandoned",
  "Duplicated",
] as const;
export const WORKFLOW_EVENTS = [
  "create",
  "claim",
  "patch",
  "complete",
  "abandon",
  "duplicate",
  "communicate",
  "unsatisfactory",
] as const;

export type WorkflowSpec = {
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
    "complete|abandon|duplicate → Closed",
    "communicate: Success → Authoritative",
    "unsatisfactory: Success|Authoritative|Abandoned → Open",
  ],
};

export type DriftFinding = {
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
  // Transitions are normative text: a mirror that lags the code authority
  // (e.g. after a reopen-rule change) must be flagged, not just name drift.
  for (const t of WORKFLOW_SPEC.transitions) {
    if (!text.includes(t)) {
      findings.push({
        severity: "error",
        message: `workflow mirror missing transition: ${t}`,
      });
    }
  }

  // Error-severity (boot repairs the mirror, so deployed mirrors pick up
  // rule changes): the actor resolved from `beneficiary` may fire
  // unsatisfactory even when not the owner.
  const beneficiaryPhrase =
    "unsatisfactory may be fired by the owner, the beneficiary, or the actor resolved from beneficiary";
  if (!text.includes(beneficiaryPhrase)) {
    findings.push({
      severity: "error",
      message: "workflow mirror missing unsatisfactory beneficiary rule",
    });
  }
  const handoverPhrase =
    "an event that changes the owner is recorded as handover";
  if (!text.includes(handoverPhrase)) {
    findings.push({
      severity: "error",
      message: "workflow mirror missing handover labeling rule",
    });
  }

  const requiredPhrases = [
    "Active = Open + owner + due_date",
    "Backlog = Open + empty owner",
    "Closed/Authoritative pieces (teams, WORKFLOW, sealed work) require due_date",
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
    `Close reasons: ${WORKFLOW_CLOSE_REASONS.join(", ")}`,
    `Events: ${WORKFLOW_EVENTS.join("|")}`,
    ...WORKFLOW_SPEC.transitions.map((t) => `Transition: ${t}`),
    "Transition: claim → Open (records owner + due_date; appended to events[])",
    "Transition: patch → any status (owner-gated content/field edit; appended to events[])",
    "unsatisfactory may be fired by the owner, the beneficiary, or the actor resolved from beneficiary",
    "an event that changes the owner is recorded as handover (from the previous owner to the new one) — visible in events[] and the feed",
    "Active = Open + owner + due_date; Backlog = Open + empty owner; Priority = earlier due_date",
    "Closed/Authoritative pieces (teams, WORKFLOW, sealed work) require due_date",
    "approved_by = optional actor id attestation (owner may set only their own id; persists across owner transfer)",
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
    "close_reason Completed|Authoritative|Abandoned|Duplicated;",
    "events create|complete|abandon|duplicate|communicate|unsatisfactory with documented transitions.",
  ].join(" ");
}
