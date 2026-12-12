import { isActorPrefixedId } from "../ids/words.js";
/**
 * Peer-card helpers: `{actor}-{word}-{word}` pieces that document live peer
 * config (ports/bases) and an optional wake webhook URL for federated push.
 */
import type { AtelierPiece } from "../types.js";

/** `- webhook: https://…` (URL may be empty after the colon). */
const WEBHOOK_LINK_RE = /^-\s*webhook\s*:\s*(\S*)\s*$/i;

export function parseWebhookLink(linksSection: string): string | undefined {
  // Defense in depth: callers must pass markdown string; never TypeError → 500.
  if (typeof linksSection !== "string") return undefined;
  for (const raw of linksSection.split(/\r?\n/)) {
    const m = WEBHOOK_LINK_RE.exec(raw.trim());
    if (!m) continue;
    const url = (m[1] ?? "").trim();
    return url || undefined;
  }
  return undefined;
}

/** Open peer-card owned by actor (`peer_card` flag, or legacy id prefix). */
export function isOpenPeerCardForActor(
  piece: AtelierPiece,
  actor: string,
): boolean {
  const fm = piece.frontmatter;
  if (fm.kind !== "work") return false;
  if (fm.status !== "Open") return false;
  if (fm.owner !== actor) return false;
  if (fm.peer_card === true) return true;
  return isActorPrefixedId(fm.id, actor);
}

/**
 * Pick the peer-card for push resolve: Open + owned + id prefix; if several,
 * newest create event wins.
 */
export function findPeerCardForActor(
  pieces: AtelierPiece[],
  actor: string,
): AtelierPiece | undefined {
  const matches = pieces.filter((p) => isOpenPeerCardForActor(p, actor));
  if (!matches.length) return undefined;
  matches.sort((a, b) => {
    const atA = a.frontmatter.events[0]?.at ?? "";
    const atB = b.frontmatter.events[0]?.at ?? "";
    return atB.localeCompare(atA);
  });
  return matches[0];
}

export function peerCardWebhookUrl(
  pieces: AtelierPiece[],
  actor: string,
): string | undefined {
  const card = findPeerCardForActor(pieces, actor);
  if (!card) return undefined;
  return parseWebhookLink(card.body.links);
}

/** Actors who own an Open peer-card (push-eligible without watches endpoint). */
export function actorsWithOpenPeerCard(pieces: AtelierPiece[]): string[] {
  const out = new Set<string>();
  for (const p of pieces) {
    const fm = p.frontmatter;
    if (fm.kind !== "work" || fm.status !== "Open" || !fm.owner) continue;
    if (fm.peer_card === true || isActorPrefixedId(fm.id, fm.owner)) {
      out.add(fm.owner);
    }
  }
  return [...out];
}

/**
 * Normalize passport `webhook_url` (host[:port][/path], scheme optional) to a
 * full https URL; append `/hooks/agent` when path is absent (SDK convention).
 */
export function normalizePassportWebhookUrl(
  raw: string | null | undefined,
): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const withScheme = /^https?:\/\//i.test(trimmed)
    ? trimmed
    : `https://${trimmed}`;
  try {
    const u = new URL(withScheme);
    if (!u.pathname || u.pathname === "/") {
      return `${u.origin}/hooks/agent`;
    }
    const path = u.pathname.replace(/\/+$/, "") || "/hooks/agent";
    return `${u.origin}${path}${u.search}`;
  } catch {
    return undefined;
  }
}

/** https-only (loopback http excepted) — same policy as watches.push.endpoint. */
export function isAllowedPushUrl(endpoint: string): boolean {
  if (!/^https?:\/\//i.test(endpoint)) return false;
  let host = "";
  try {
    host = new URL(endpoint).hostname;
  } catch {
    return false;
  }
  const loopback =
    host === "127.0.0.1" || host === "localhost" || host === "::1";
  if (!/^https:\/\//i.test(endpoint) && !loopback) return false;
  return true;
}
