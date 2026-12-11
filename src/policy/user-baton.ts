import type { AuthConfig } from "../auth/users.js";
import { isKnownActor } from "../auth/users.js";

/**
 * Resolve the allowlisted actor who holds the results baton from freeform `user`.
 * Convention: trailing `(actorId)` in the nickname, or exact match to ATELIER_USERS.
 */
export function resolveBatonActor(
  user: string | undefined | null,
  auth: AuthConfig | undefined,
): string | undefined {
  if (!user || !auth) return undefined;
  const trimmed = user.trim();
  if (!trimmed) return undefined;
  const paren = /\(([A-Za-z0-9._-]+)\)\s*$/.exec(trimmed);
  if (paren) {
    const id = paren[1];
    if (isKnownActor(auth, id)) return id;
  }
  if (isKnownActor(auth, trimmed)) return trimmed;
  return undefined;
}
