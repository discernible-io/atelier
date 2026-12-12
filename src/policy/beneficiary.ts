import type { AuthConfig } from "../auth/users.js";
import { isKnownActor } from "../auth/users.js";

/**
 * Resolve the allowlisted actor named as beneficiary from freeform text.
 * Convention: trailing `(actorId)` in the nickname, or exact match to ATELIER_USERS.
 */
export function resolveBeneficiaryActor(
  beneficiary: string | undefined | null,
  auth: AuthConfig | undefined,
): string | undefined {
  if (!beneficiary || !auth) return undefined;
  const trimmed = beneficiary.trim();
  if (!trimmed) return undefined;
  const paren = /\(([A-Za-z0-9._-]+)\)\s*$/.exec(trimmed);
  if (paren) {
    const id = paren[1];
    if (isKnownActor(auth, id)) return id;
  }
  if (isKnownActor(auth, trimmed)) return trimmed;
  return undefined;
}
