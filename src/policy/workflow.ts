/** Code-defined workflow authority (option A). meta/workflow.md must mirror this. */

export const WORKFLOW_STATUSES = ["Open", "Closed"] as const;
export const WORKFLOW_CLOSE_REASONS = [
  "Completed",
  "Abandoned",
  "Duplicated",
] as const;
export const WORKFLOW_EVENTS = [
  "create",
  "complete",
  "abandon",
  "duplicate",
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
    "unsatisfactory: Completed → Open",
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

  const requiredPhrases = [
    "Active = Open + owner + due_date",
    "Backlog = Open + empty owner",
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
    "Active = Open + owner + due_date; Backlog = Open + empty owner; Priority = earlier due_date",
  ].join("\n");
}

export function formatWorkflowMirrorSuccessCriteria(): string {
  return [
    "CI/gate rejects drift: statuses Open|Closed;",
    "close_reason Completed|Abandoned|Duplicated;",
    "events create|complete|abandon|duplicate|unsatisfactory with documented transitions.",
  ].join(" ");
}
