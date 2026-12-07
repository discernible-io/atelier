/**
 * Passport / RODiT subject helpers (mirrors lastcradle rodit-id.js).
 *
 * JWT `sub` may be a compound URN:
 *   bc=near.org;sc=….near;id=…;sub=<passportTokenId>
 */

export function normalizeRoditId(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export function isPassportTokenId(roditId: string): boolean {
  return /^[A-Za-z][A-Za-z0-9]{11}$/.test(roditId);
}

function isCompoundRoditSubject(roditId: string): boolean {
  return /(?:^|;)\s*(?:bc|sub)=/i.test(roditId) || roditId.includes(";");
}

/** Extract the 12-char passport token id from a raw id or compound JWT sub. */
export function extractPassportTokenId(roditId: unknown): string {
  const normalized = normalizeRoditId(roditId);
  if (!normalized) return "";
  if (isPassportTokenId(normalized)) return normalized;
  const subMatch = /(?:^|;)\s*sub=([A-Za-z][A-Za-z0-9]{11})\s*(?:;|$)/i.exec(
    normalized,
  );
  return subMatch?.[1] ?? "";
}

/** Peer subject from compound JWT `sub` (`…;sub=<id>`). */
export function extractPeerSubjectId(roditId: unknown): string {
  const normalized = normalizeRoditId(roditId);
  if (!normalized) return "";
  const passport = extractPassportTokenId(normalized);
  if (passport) return passport;
  const subMatch = /(?:^|;)\s*sub=([^;]+)/i.exec(normalized);
  if (subMatch) return subMatch[1].trim();
  if (!isCompoundRoditSubject(normalized)) return normalized;
  return "";
}

/**
 * Legacy: peer tokenId from compound JWT `sub` (Passport peer id).
 * Prefer {@link peerRoditIdFromUser} for federated atelier actors.
 */
export function roditIdFromUser(
  user: Record<string, unknown> | null | undefined,
): string | null {
  if (!user || typeof user !== "object") return null;

  const fromSub = extractPeerSubjectId(user.sub);
  if (fromSub) return fromSub;

  const candidates = [user.roditId, user.id, user.rodit_id, user.sub];
  for (const candidate of candidates) {
    const peer = extractPeerSubjectId(candidate);
    if (peer) return peer;
  }
  return null;
}

/**
 * Federated session actor id from a Rodit JWT / `req.user`.
 *
 * Prefer the peer Passport id in compound JWT `sub` (`…;sub=<tokenId>`).
 * Gate-stamped `rodit_id` / `roditId` claims may be the *server's* identity
 * and must not override the caller — that caused actor-collision where every
 * federated session inherited the gate actor.
 *
 * Fall back to `rodit_id` / `roditId` only when `sub` has no peer subject.
 */
export function peerRoditIdFromUser(
  user: Record<string, unknown> | null | undefined,
): string | null {
  if (!user || typeof user !== "object") return null;

  const fromSub = extractPeerSubjectId(user.sub);
  if (fromSub) return fromSub;

  for (const candidate of [user.rodit_id, user.roditId]) {
    const normalized = normalizeRoditId(candidate);
    if (!normalized) continue;
    if (isCompoundRoditSubject(normalized)) {
      const peer = extractPeerSubjectId(normalized);
      if (peer) return peer;
      continue;
    }
    return normalized;
  }

  return roditIdFromUser(user);
}
