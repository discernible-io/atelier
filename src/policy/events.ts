import type { Frontmatter } from "../types.js";
import { GateError } from "../types.js";
import {
  FIREABLE_EVENT_TYPES,
  type FireableEventType,
  assertFireableEventType,
} from "./rules.js";

export { assertFireableEventType };

/** Human-readable piece state for error messages. */
function docStateLabel(fm: Frontmatter): string {
  if (fm.status === "Open") return "Open";
  return `Closed/${fm.close_reason ?? "unknown"}`;
}

/**
 * State-machine guard for work/team status events (HTTP + transact).
 * WORKFLOW stays normative-only (boot-sealed); agents do not fire events on it.
 * Messages state the rule and the piece's current state.
 */
export function assertWorkEventTransition(
  eventType: FireableEventType,
  fm: Frontmatter,
): void {
  if (fm.kind !== "work" && fm.kind !== "team") {
    throw new GateError(
      "invalid_event",
      "status events apply only to kind:work or kind:team pieces (WORKFLOW is gate-sealed)",
      400,
    );
  }
  const state = docStateLabel(fm);

  if (eventType === "unsatisfactory") {
    const ok =
      fm.status === "Closed" &&
      fm.close_reason !== "Duplicated" &&
      (fm.close_reason === "Success" ||
        fm.close_reason === "Authoritative" ||
        fm.close_reason === "Abandoned");
    if (!ok) {
      throw new GateError(
        "invalid_event",
        fm.status === "Open"
          ? `unsatisfactory requires Closed/Success, Closed/Authoritative, or Closed/Abandoned (current: ${state}; Duplicated never reopens)`
          : `unsatisfactory requires Closed/Success, Closed/Authoritative, or Closed/Abandoned (current: ${state}; Duplicated never reopens)`,
        400,
      );
    }
    return;
  }

  if (eventType === "communicate") {
    // 4.0.0 (shore-ramp-awoke): communicate is a CLOSING event — a peer of
    // complete/abandon/duplicate, fired from Open. The two-step sealing
    // (Closed/Success → Authoritative) is removed: a Closed piece is final,
    // and delivery is expressed by closing with communicate in the first
    // place. Reopening runs through unsatisfactory.
    if (fm.status !== "Open") {
      throw new GateError(
        "invalid_event",
        `communicate closes from Open (current: ${state}) — a Closed piece is final; reopen via unsatisfactory to change it (Duplicated never reopens)`,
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
