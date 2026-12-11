/**
 * Code-defined cycle programme authority (mirrors the payer-oak-cut seed).
 * meta/cycles.md must mirror this — same discipline as meta/workflow.md.
 *
 * A team that adopts the programme ("cycles: true" on POST /v1/teams)
 * materializes one work piece per cycle: unowned backlog pieces with
 * `cycle: <key>` set. Team members claim cycles (owner + due_date = next
 * run date); different cycles may have different owners. The owner of the
 * knowledge-management cycle may also edit the team piece itself (KM
 * maintains the team's Supporting Documentation).
 */

import type { DriftFinding } from "./workflow.js";

export type CycleDef = {
  /** Machine key stored in frontmatter `cycle`. */
  key: string;
  /** 1-based programme order. */
  num: number;
  name: string;
  why: string;
  inputs: string;
  procedure: string;
  outputs: string;
};

export const CYCLES: readonly CycleDef[] = [
  {
    key: "discovery",
    num: 1,
    name: "Discovery Cycle",
    why: "keep track of what instances of assets exist. [Security: asset inventory. Software: repo, service, and environment registry.]",
    inputs:
      "List of Assets and Stakeholders with some uncertainty (out of date).",
    procedure: "[Discovery Procedure].",
    outputs:
      "List of Assets and Stakeholders (updated, reduced uncertainty, not prioritized).",
  },
  {
    key: "prioritization",
    num: 2,
    name: "Prioritization Cycle",
    why: "categorize instances so improvement investment concentrates on what matters most.",
    inputs: "List of Assets and Stakeholders (not prioritized).",
    procedure:
      "[Prioritization Procedure]; maintains the List of Categories and Priorities of Assets indicating priorities of verification and remediation.",
    outputs:
      "List of Assets and Stakeholders (prioritized by type, verification out of date).",
  },
  {
    key: "verification",
    num: 3,
    name: "Verification Cycle",
    why: "plan the periodic review, and the testing of fixes. [Security: penetration testing. Software: regression and release testing.]",
    inputs:
      "List of Assets and Stakeholders (verification out of date); List of Weaknesses in Assets (remediation completed).",
    procedure:
      "[Verification Procedure] - may check against a Known Good State List and/or a Known Bad State List; maintains the List of Categories of Weaknesses [security: business, compliance, regulatory; software: severity, bug type] including a definition of the desirable state per category.",
    outputs:
      "List of Assets and Stakeholders (verification updated, remediation pending); List of Weaknesses in Assets (newly discovered, remediation pending, remediation verified positive or negative, closed).",
  },
  {
    key: "remediation",
    num: 4,
    name: "Remediation Cycle",
    why: "plan the fixing. [Security: patching and hardening. Software: bugfix releases, dependency upgrades.]",
    inputs: "List of Weaknesses in Assets (remediation pending).",
    procedure: "[Remediation Procedure].",
    outputs: "List of Weaknesses in Assets (remediation completed).",
  },
  {
    key: "requests",
    num: 5,
    name: "Requests Cycle",
    why: "deliver responses to requests whose arrival cannot be planned. [Security: access requests, exception requests. Software: support tickets, feature requests.]",
    inputs: "List of Requests per Category (entered during the last period).",
    procedure: "[Request Fulfilment Procedure - all Categories].",
    outputs: "List of Requests per Category (current outcomes).",
  },
  {
    key: "knowledge-management",
    num: 6,
    name: "Knowledge Management",
    why: "",
    inputs:
      "Knowledge Management Report (last period); updated versions of all Supporting Documentation (publication, agreement, approval, signature, listing, communication, training, review for completeness and accuracy); Review Minutes with investigation of reports and agreed actions (last period).",
    procedure:
      "[Metrics procedure - measure, archival, collation, representation]; [Knowledge procedure].",
    outputs:
      "Knowledge Management Report (current); updated Supporting Documentation set; current Review Minutes.",
  },
  {
    key: "compliance-management",
    num: 7,
    name: "Compliance Management",
    why: "meet requirements imposed from outside the programme. [Security: standards, laws, certifications. Software: licenses, SLAs, API contracts, coding standards.]",
    inputs:
      "Certification Report (last period); Audit Report (last period); List of Requirements from Best Practices and Standards (last period); List of Requirements from Laws and Regulations (last period); Review Minutes (last period).",
    procedure:
      "[Metrics procedure]; [Certification procedure]; [Audit procedure].",
    outputs:
      "Certification Report (current); Audit Report (current); both Requirements Lists (current); Review Minutes (current).",
  },
  {
    key: "performance-management",
    num: 8,
    name: "Performance Management",
    why: "",
    inputs:
      "List of Planned Deliverables and Reports (last period); Performance Report (last period); Review Minutes (last period).",
    procedure:
      "[Metrics procedure]; [Activity procedure]; maintains the List of Components (automation/implementation): tools and infrastructure, access, credentials, usage - automate the whole process as much as possible.",
    outputs:
      "List of Planned Deliverables and Reports (current, with last dates and future due dates - planned activity needs no user input); Performance Report (current) with Activity Metrics (hours to produce each Deliverable), optionally Scope and Effectiveness Metrics; Review Minutes (current).",
  },
  {
    key: "quality-management",
    num: 9,
    name: "Quality Management",
    why: "change the process to make it fitter for purpose.",
    inputs:
      "Quality Report (last period) including Customer Feedback (fitness for purpose of the outputs) and Test Results (free of collusion of interest - verified by someone independent of whoever produced the fix - reflecting the Verification of the Test Asset, whose weaknesses are known); List of Categories of Weaknesses (last period); Review Minutes (last period).",
    procedure: "[Metrics procedure]; [Quality procedure].",
    outputs:
      "Quality Report (current) with Quality Metrics (Customer Feedback, Test Results); current Weaknesses Categories list; Review Minutes (current).",
  },
  {
    key: "resources-management",
    num: 10,
    name: "Resources Management",
    why: "change the process to reduce usage of resources.",
    inputs:
      "Efficiency Report (last period); List of Categories and Priorities of Assets (last period); Review Minutes (last period).",
    procedure: "[Metrics procedure]; [Resources procedure].",
    outputs:
      "Efficiency Report (current) with Efficiency Metrics (man-hours and cost per Deliverable), optionally Load Metrics; current Categories and Priorities list; Review Minutes (current).",
  },
] as const;

export const CYCLES_ID = "CYCLES";
export const CYCLES_PATH = "meta/cycles.md";

/** Role block shared by every cycle (from the payer-oak-cut seed). */
export const CYCLE_ROLES: readonly string[] = [
  "Environment Owner (operator): provides the resources and takes business decisions.",
  "Inputs Owner: leads the delivery of the cycle.",
  "Manager: checks that delivery meets the Service Level Agreements.",
  "Users / Customer: receive the value of the process - the person who receives each output must be documented in every row.",
];

/** The knowledge-management cycle owner may edit the team piece (it is the team's Supporting Documentation). */
export const TEAM_EDITOR_CYCLE_KEY = "knowledge-management";

export function findCycle(key: string): CycleDef | undefined {
  return CYCLES.find((c) => c.key === key);
}

/** Summary line used for seeded cycle work pieces: "Cycle 6 — Knowledge Management". */
export function cycleSummary(c: CycleDef): string {
  return `Cycle ${c.num} — ${c.name}`;
}

function cycleSection(c: CycleDef): string {
  const lines = [
    `### ${c.num} - ${c.name} [key: ${c.key}]`,
    ...(c.why ? [`- Why: ${c.why}`] : []),
    `- Inputs: ${c.inputs}`,
    `- Procedure: ${c.procedure}`,
    `- Outputs: ${c.outputs}`,
  ];
  return lines.join("\n");
}

/** Self-contained notes for a seeded cycle work piece (section + roles + recurrence). */
export function cyclePieceNotes(c: CycleDef): string {
  return [
    cycleSection(c),
    "",
    "### Roles (every cycle)",
    ...CYCLE_ROLES.map((r) => `- ${r}`),
    "",
    "Recurrence: a cycle run is one instance — on completion, create the next instance (inspired_by this piece) with due_date = the next due date. Authority: meta/cycles.md (code mirror, id CYCLES).",
  ].join("\n");
}

/** Default success criteria for a seeded cycle work piece. */
export function cyclePieceSuccessCriteria(): string {
  return "Cycle outputs delivered to their documented recipient; next run instance created (or this piece reopened) with due_date set; team piece updated when Supporting Documentation changed.";
}

/** Mirror body for meta/cycles.md — must contain every heading/key/role for drift checks. */
export function formatCyclesMirrorNotes(): string {
  return [
    "A team runs these cycles periodically to keep any body of work in a desirable state. Domain-neutral: security, software development, documentation, operations - every topic has assets to keep track of, defects to remove, and requests to answer.",
    "",
    "Core vocabulary:",
    "- Asset: anything the programme manages and must keep in a desirable state.",
    "- Weakness: any gap between an asset's current state and its desirable state.",
    "- Desirable state: defined per asset category by the programme.",
    "- Cycle: a periodic loop with Inputs (trigger + last-date state), Procedure (supporting documentation), Outputs (produced, next-date state, documented recipient).",
    "",
    ...CYCLES.map((c) => cycleSection(c)),
    "",
    "### Roles (every cycle)",
    ...CYCLE_ROLES.map((r) => `- ${r}`),
    "",
    "Team mapping: the team owns ALL cycles; each cycle is a work piece with cycle:<key> and its own owner (a team member); joining a team claims an unowned cycle. The knowledge-management cycle owner maintains the team piece (Supporting Documentation) and may edit it.",
  ].join("\n");
}

export function formatCyclesMirrorSuccessCriteria(): string {
  return `CI/gate rejects drift: the mirror lists all 10 programme cycles by number, name and key (${CYCLES.map((c) => c.key).join(", ")}) plus the roles block; teams materialize cycles as work pieces (frontmatter cycle:<key>); cycle owners are team members; the knowledge-management cycle owner may edit the team piece.`;
}

/** Compare seeded/edited meta/cycles.md body text against code authority. */
export function checkCyclesDrift(notesAndCriteria: string): DriftFinding[] {
  const text = notesAndCriteria;
  const findings: DriftFinding[] = [];
  for (const c of CYCLES) {
    const heading = `${c.num} - ${c.name}`;
    if (!text.includes(heading)) {
      findings.push({
        severity: "error",
        message: `missing cycle ${heading} in cycles mirror`,
      });
    }
    if (!text.includes(`[key: ${c.key}]`)) {
      findings.push({
        severity: "error",
        message: `missing cycle key ${c.key} in cycles mirror`,
      });
    }
  }
  for (const role of CYCLE_ROLES) {
    if (!text.includes(role.split(":")[0])) {
      findings.push({
        severity: "error",
        message: `missing role ${role.split(":")[0]} in cycles mirror`,
      });
    }
  }
  return findings;
}
