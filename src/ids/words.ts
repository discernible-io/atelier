/**
 * Doc id scheme: word-word-word (EFF short list, 1295 words -> ~2.2e9 space).
 *
 * Replaces ULID as the generator for NEW pieces. Rationale (operator
 * decision 2026-12-10): human-readable/speakable/typeable ids — the board's
 * differentiator is cross-team human trust; ids are dictated in calls,
 * pasted into chats, and read in feeds. ~16 chars vs 26.
 *
 * Tradeoffs accepted (see the id-scheme proposal):
 * - not time-ordered — creation time is data (events[0].at, commit dates),
 *   not id-encoding; board sorts are due_date-first with stable tie-breaks
 * - collisions possible — generation retries against the current id set;
 *   duplicate ids remain rejected at promote (pre-receive) and create
 * - EXISTING ULIDs are never renamed (history is immutable; ids are opaque)
 */
import { randomInt } from "node:crypto";
import { WORDS } from "./wordlist.generated.js";

export { WORDS };
export const WORD_ID_RE = /^[a-z]{3,8}-[a-z]{3,8}-[a-z]{3,8}$/;

/** True when the id looks like a legacy 26-char ULID (Crockford base32). */
export function isUlid(value: string): boolean {
  return /^[0-9][0-9A-HJKMNP-TV-Za-z]{25}$/.test(value);
}

export function wordCount(): number {
  return WORDS.length;
}

/**
 * Generate a fresh unique doc id, retrying against `taken` (the live id
 * set). Collisions are astronomically rare at board scale but detected.
 */
export function newDocId(taken: Iterable<string> = []): string {
  const takenSet = taken instanceof Set ? taken : new Set(taken);
  for (let attempt = 0; attempt < 16; attempt++) {
    const id = `${WORDS[randomInt(WORDS.length)]}-${WORDS[randomInt(WORDS.length)]}-${WORDS[randomInt(WORDS.length)]}`;
    if (!takenSet.has(id)) return id;
  }
  throw new Error("id generation exhausted retries (id space exhausted?)");
}

/** Two trailing EFF words after a fixed actor/rodit prefix (peer-card ids). */
const ACTOR_SUFFIX_RE = /^[a-z]{3,8}-[a-z]{3,8}$/;

/**
 * Peer-card id: `{actor}-{word}-{word}`. First segment is the session actor
 * (Passport token id or API-key name); last two are dictionary words.
 */
export function isActorPrefixedId(id: string, actor: string): boolean {
  const prefix = `${actor}-`;
  if (!id.startsWith(prefix)) return false;
  return ACTOR_SUFFIX_RE.test(id.slice(prefix.length));
}

/** Generate a unique `{actor}-{word}-{word}` id. */
export function newActorPrefixedId(
  actor: string,
  taken: Iterable<string> = [],
): string {
  const trimmed = actor.trim();
  if (!trimmed) {
    throw new Error("actor required for peer-card id");
  }
  const takenSet = taken instanceof Set ? taken : new Set(taken);
  for (let attempt = 0; attempt < 16; attempt++) {
    const id = `${trimmed}-${WORDS[randomInt(WORDS.length)]}-${WORDS[randomInt(WORDS.length)]}`;
    if (!takenSet.has(id)) return id;
  }
  throw new Error("peer-card id generation exhausted retries");
}
