import type { Frontmatter } from "../types.js";
import { GateError } from "../types.js";
import {
  FIREABLE_EVENT_TYPES,
  type FireableEventType,
  assertFireableEventType,
} from "./rules.js";

export { assertFireableEventType };

/** Human-readable piece state for error messages. */
export function docStateLabel(fm: Frontmatter): string {
  if (fm.status === "Open") return "Open";
  return `Closed/${fm.close_reason ?? "unknown"}`;
}

/**
 * State-machine guard for work-piece status events (HTTP + transact).
 * Messages state the rule and the piece's current state.
 */
export function assertWorkEventTransition(
  eventType: FireableEventType,
  fm: Frontmatter,
): void {
  if (fm.kind !== "work") {
    throw new GateError(
      "invalid_event",
      "status events apply only to kind:work pieces (use team/work create paths for other kinds)",
      400,
    );
  }
  const state = docStateLabel(fm);

  if (eventType === "unsatisfactory") {
    const ok =
      fm.status === "Closed" &&
      fm.close_reason !== "Duplicated" &&
      (fm.close_reason === "Completed" ||
        fm.close_reason === "Authoritative" ||
        fm.close_reason === "Abandoned");
    if (!ok) {
      throw new GateError(
        "invalid_event",
        fm.status === "Open"
          ? `unsatisfactory requires Closed/Completed, Closed/Authoritative, or Closed/Abandoned (current: ${state}; Duplicated never reopens)`
          : `unsatisfactory requires Closed/Completed, Closed/Authoritative, or Closed/Abandoned (current: ${state}; Duplicated never reopens)`,
        400,
      );
    }
    return;
  }

  if (eventType === "communicate") {
    if (fm.status !== "Closed" || fm.close_reason !== "Completed") {
      throw new GateError(
        "invalid_event",
        `communicate requires Closed/Completed (current: ${state})`,
        400,
      );
    }
    return;
  }

  if (fm.status !== "Open") {
    throw new GateError(
      "invalid_event",
      `${eventType} requires Open status (current: ${state})`,
      400,
    );
  }
}
