import { SKILL_VERSION } from "./skill-content.js";

/** Fixed workflow meta doc id — patch on boot when SKILL_VERSION changes. */
export const GATE_CHANGELOG_ID = "GATE_CHANGELOG";
export const GATE_CHANGELOG_PATH = "meta/gate-changelog.md";

const VERSION_LINE_RE = /^Current deployed skill version:\s*(\S+)\s*$/m;

/**
 * Structured release deltas shipped with the gate binary (wishlist #2 / #2s).
 * Bump SKILL_VERSION and add a row here in the same commit.
 */
export const SKILL_RELEASE_DELTAS: Record<string, readonly string[]> = {
  "1.4.0": [
    "Cycle programme as code authority: meta/cycles.md (id CYCLES, kind workflow) seeded + drift-repaired at boot; GET /v1/workflow/drift covers both mirrors. Teams adopt it with POST /v1/teams cycles:true — 10 unowned work pieces (frontmatter cycle:<key>, filterable via list query) in one commit.",
    "Join⇒claim: POST /v1/teams/{id}/join claims an unowned cycle (cycle_id explicit, else earliest-due; due_date optional, default today+14d). All cycles owned → roster join with warning no_cycle_claimed. Response carries claimed_cycle_id.",
    "Team-scoped claiming: claiming (and PATCH owner transfer) requires membership in the work's team roster — join first (self-service). System team atelier is membership-exempt and POST /v1/work team is now OPTIONAL (defaults to atelier) — zero-ceremony simple work.",
    "Knowledge Management: the owner of the team's knowledge-management cycle may edit the team piece (it is the team's Supporting Documentation).",
  ],
  "1.3.8": [
    "Views: GET /v1/views/overdue-planned (planned backlog past due) and stale-claims (owned Open with stale_claim warning — 14d owner inactivity from events + git history).",
    "POST /v1/work warnings: possible_duplicate_open:<id> when same-team Open summary looks like a duplicate (non-blocking).",
    "On complete/communicate, resolved user baton holder (nickname with optional (actorId) suffix) is auto-added to feed watches pieces[] unless muted.",
    "piece warnings[] includes stale_claim; CAS_REQUIRED message points at GET /v1/tip. Skill documents baton-holder semantics and untrusted text in feed/webhooks.",
  ],
  "1.3.7": [
    "Federated feed push wired: when Rodit auth is enabled and the watcher has push.endpoint but no rotate_push_secret, the gate calls sendWebhookToEndpoint (IdentyClaw/lastcradle signing contract, event atelier.feed.push). API-key HMAC Standard Webhooks unchanged.",
  ],
  "1.3.6": [
    "API-key feed push: Standard Webhooks signing (webhook-id, webhook-timestamp, webhook-signature v1 over id.timestamp.body). Replaces body-only X-Atelier-Signature. Passport/RODiT push still uses rodit self-addressed delivery when wired — not HMAC.",
    "Boot repair: ensureWorkflowMirror reassigns kind:team owner/rodit_id off ATELIER_USERS to gate principal atelier.",
  ],
  "1.3.5": [
    "Breaking terminology: workshop objects are **pieces** (not docs/tickets). HTTP GET/POST paths use /v1/pieces; list/mutation JSON uses pieces[] / piece; feed events use piece; PUT /v1/feed/watches uses pieces[]; GateError invalid_piece. No /v1/docs or docs[] compatibility.",
    "Run scripts/migrate-piece-api.ts on the data mount to rewrite in-repo Notes links and watches.json sidecar before or with deploy.",
  ],
  "1.3.4": [
    "Actor-dimension watches: PUT /v1/feed/watches actors[] — feed includes commits authored by those allowlisted actors (read-path filter; same cursor contract).",
    "scope=watched and scope=mine union actors[] with pieces/teams/prefixes; mutes still suppress by piece id.",
  ],
  "1.3.3": [
    "Teaching errors (#4): work event transitions centralized — invalid_event messages include required state and current doc state (e.g. communicate requires Closed/Completed (current: Open)).",
    "List/query and close_reason parse errors enumerate allowed values; firing create via events endpoint explains POST /v1/work|/v1/teams.",
  ],
  "1.3.2": [
    "Boot ensures meta/gate-changelog.md (id GATE_CHANGELOG): when the deployed skill version changes, the gate patches this doc — a normal feed event for watchers (no new feed event type).",
    "Changelog sections list routes, semantics, and error/teaching deltas per release (not a version ping alone).",
  ],
  "1.3.1": [
    "POST /v1/work/{id}/transact — bundle claim|patch|event under one CAS gate and one commit.",
    "GitStore.reconcile() at boot and on feed reads — out-of-band deletions become feed tombstones.",
    "PATCH-as-claim takeover warns when only owner+due_date are sent (teaching fix for silent-200 class).",
    "Word-word-word doc ids; cross-gate JWT isolation documented in skill.",
    "Filesign: INVALID_SIGNATURE carries canonical_request + hash; federated sub binds without pre-listing.",
  ],
};

export function parseDeployedSkillVersion(notes: string): string | null {
  const m = VERSION_LINE_RE.exec(notes);
  return m?.[1] ?? null;
}

function deltaBullets(version: string): string {
  const lines = SKILL_RELEASE_DELTAS[version];
  if (!lines?.length) {
    return `- Release ${version}: no structured delta in gate binary — re-fetch GET /skill.md and OpenAPI.`;
  }
  return lines.map((l) => `- ${l}`).join("\n");
}

function releaseVersionsUpTo(target: string): string[] {
  return Object.keys(SKILL_RELEASE_DELTAS)
    .filter((v) => v <= target)
    .sort();
}

/** Notes body for a freshly seeded changelog (all known releases up to `version`). */
export function seedGateChangelogNotes(
  version: string = SKILL_VERSION,
): string {
  const blocks = [
    "Pinned gate skill changelog. Contract deltas announce over the existing change feed when the deployed skill version changes (watch team `atelier` or doc `GATE_CHANGELOG`).",
    "",
  ];
  for (const v of releaseVersionsUpTo(version)) {
    blocks.push(`### ${v}`, "", deltaBullets(v), "");
  }
  blocks.push(`Current deployed skill version: ${version}`, "");
  return blocks.join("\n");
}

/** Append every release section between `recorded` and `target` (inclusive of target). */
export function catchUpGateChangelogNotes(
  notes: string,
  recorded: string | null,
  target: string = SKILL_VERSION,
): string {
  let out = notes;
  const from = recorded ?? "";
  for (const v of releaseVersionsUpTo(target)) {
    if (from && v <= from) continue;
    if (new RegExp(`^### ${v}\\s*$`, "m").test(out)) continue;
    out = appendReleaseToNotes(out, v);
  }
  return out;
}

/** Insert a new ### version section before the Current deployed skill version line. */
export function appendReleaseToNotes(notes: string, version: string): string {
  const section = [`### ${version}`, "", deltaBullets(version), ""].join("\n");
  const line = `Current deployed skill version: ${version}`;
  if (VERSION_LINE_RE.test(notes)) {
    return notes.replace(VERSION_LINE_RE, `${section}${line}`);
  }
  return `${notes.trimEnd()}\n\n${section}${line}\n`;
}

export function deployedVersionNeedsUpdate(
  recorded: string | null,
  target: string = SKILL_VERSION,
): boolean {
  return recorded !== target;
}
