/**
 * Stored-byte rewrite for the 5.0.0 vocabulary.
 * Frontmatter only, plus the WORKFLOW normative mirror. Changelog history stays.
 */
import {
  formatWorkflowMirrorNotes,
  formatWorkflowMirrorSuccessCriteria,
  joinWorkflowNotes,
  splitWorkflowNotes,
} from "../policy/workflow.js";

const CLOSE_REASON_MAP: Record<string, string> = {
  Success: "Succeeded",
  Completed: "Succeeded",
  Authoritative: "Communicated",
};

export type Schema5Rewrite = {
  text: string;
  changed: boolean;
  closeReason: boolean;
  events: number;
  workflowMirror: boolean;
};

function splitFrontmatter(raw: string): { fm: string; rest: string } | null {
  if (!raw.startsWith("---")) return null;
  const end = raw.indexOf("\n---", 3);
  if (end < 0) return null;
  return { fm: raw.slice(3, end), rest: raw.slice(end) };
}

function rewriteCloseReason(fm: string): { fm: string; changed: boolean } {
  const next = fm.replace(
    /^close_reason:\s*(['"]?)(Success|Completed|Authoritative)\1\s*$/m,
    (_m, _q, value: string) => `close_reason: ${CLOSE_REASON_MAP[value]}`,
  );
  return { fm: next, changed: next !== fm };
}

function rewriteCompleteEvents(fm: string): { fm: string; count: number } {
  let count = 0;
  const next = fm.replace(
    /^(\s*type:\s*)(['"]?)complete\2\s*$/gm,
    (_m, prefix: string) => {
      count += 1;
      return `${prefix}success`;
    },
  );
  return { fm: next, count };
}

function sectionBody(rest: string, heading: string): string | null {
  // Do not use the `m` flag here: `$` would then match every line end and the
  // non-greedy capture would stop after the first Notes line.
  const re = new RegExp(
    `(?:^|\\n)## ${heading}[ \\t]*\\n([\\s\\S]*?)(?=\\n## |$)`,
  );
  const m = re.exec(rest);
  return m ? m[1].replace(/^\n/, "").replace(/\n$/, "") : null;
}

function replaceSection(rest: string, heading: string, body: string): string {
  const re = new RegExp(
    `((?:^|\\n)## ${heading}[ \\t]*\\n)([\\s\\S]*?)(?=\\n## |$)`,
  );
  if (!re.test(rest)) return rest;
  return rest.replace(re, `$1\n${body.trim()}\n\n`);
}

function rewriteWorkflowMirror(rest: string): {
  rest: string;
  changed: boolean;
} {
  const notes = sectionBody(rest, "Notes") ?? "";
  const { changelog } = splitWorkflowNotes(notes);
  const nextCriteria = formatWorkflowMirrorSuccessCriteria();
  const nextNotes = changelog
    ? joinWorkflowNotes(formatWorkflowMirrorNotes(), changelog)
    : formatWorkflowMirrorNotes();
  let next = replaceSection(rest, "Success Criteria", nextCriteria);
  next = replaceSection(next, "Notes", nextNotes);
  return { rest: next, changed: next !== rest };
}

/** Rewrite one piece markdown file to the 5.0.0 stored schema. */
export function rewritePieceSchema5(raw: string): Schema5Rewrite {
  const parts = splitFrontmatter(raw);
  if (!parts) {
    return {
      text: raw,
      changed: false,
      closeReason: false,
      events: 0,
      workflowMirror: false,
    };
  }
  const close = rewriteCloseReason(parts.fm);
  const events = rewriteCompleteEvents(close.fm);
  let rest = parts.rest;
  let workflowMirror = false;
  if (
    /^kind:\s*workflow\s*$/m.test(events.fm) ||
    /^id:\s*WORKFLOW\s*$/m.test(events.fm)
  ) {
    const wf = rewriteWorkflowMirror(rest);
    rest = wf.rest;
    workflowMirror = wf.changed;
  }
  const text = `---${events.fm}${rest}`;
  return {
    text,
    changed: text !== raw,
    closeReason: close.changed,
    events: events.count,
    workflowMirror,
  };
}

export function legacySchema5Tokens(raw: string): string[] {
  const parts = splitFrontmatter(raw);
  if (!parts) return [];
  const hits: string[] = [];
  if (
    /^close_reason:\s*['"]?(Success|Completed|Authoritative)['"]?\s*$/m.test(
      parts.fm,
    )
  ) {
    hits.push("close_reason");
  }
  if (/^\s*type:\s*['"]?complete['"]?\s*$/m.test(parts.fm)) {
    hits.push("event:complete");
  }
  return hits;
}
