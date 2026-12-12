import dns from "node:dns/promises";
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

/** Loopback hosts allowed for http:// (operator/dev receivers). */
export function isLoopbackHost(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, "");
  return h === "127.0.0.1" || h === "localhost" || h === "::1";
}

/**
 * True when an IPv4/IPv6 literal is non-global (RFC1918, link-local, ULA,
 * loopback, multicast, unspecified, CGNAT).
 */
export function isNonGlobalIp(ip: string): boolean {
  const v = ip.toLowerCase().replace(/^\[|\]$/g, "");
  if (v === "::" || v === "::1") return true;
  if (v.includes(":")) {
    // IPv6: fc00::/7 ULA, fe80::/10 link-local, ff00::/8 multicast, ::ffff:mapped
    if (v.startsWith("fc") || v.startsWith("fd")) return true;
    if (
      v.startsWith("fe8") ||
      v.startsWith("fe9") ||
      v.startsWith("fea") ||
      v.startsWith("feb")
    )
      return true;
    if (v.startsWith("ff")) return true;
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(v);
    if (mapped) return isNonGlobalIp(mapped[1]);
    return false;
  }
  const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(v);
  if (!m) return false;
  const a = Number(m[1]);
  const b = Number(m[2]);
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a >= 224) return true; // multicast / reserved
  return false;
}

const BLOCKED_PUSH_HOSTS = new Set([
  "metadata.google.internal",
  "metadata.google",
  "instance-data",
]);

/**
 * https-only (loopback http excepted). Rejects literal private/link-local IPs
 * and known metadata hostnames. DNS→private is re-checked at deliver time.
 */
export function isAllowedPushUrl(endpoint: string): boolean {
  if (!/^https?:\/\//i.test(endpoint)) return false;
  let u: URL;
  try {
    u = new URL(endpoint);
  } catch {
    return false;
  }
  const host = u.hostname;
  const loopback = isLoopbackHost(host);
  if (!/^https:\/\//i.test(endpoint) && !loopback) return false;
  if (BLOCKED_PUSH_HOSTS.has(host.toLowerCase())) return false;
  // Literal IP in the URL — block non-global (except explicit loopback exception).
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host) || host.includes(":")) {
    if (loopback) return true;
    if (isNonGlobalIp(host)) return false;
  }
  return true;
}

/**
 * Resolve hostname and reject if any address is non-global (unless loopback
 * exception for http receivers). Call at deliver time to close DNS rebinding.
 */
export async function assertPushUrlResolvesPublic(
  endpoint: string,
): Promise<void> {
  if (!isAllowedPushUrl(endpoint)) {
    throw new Error(`push URL rejected by policy: ${endpoint}`);
  }
  let u: URL;
  try {
    u = new URL(endpoint);
  } catch {
    throw new Error(`invalid push URL: ${endpoint}`);
  }
  if (isLoopbackHost(u.hostname)) return;
  const results = await dns.lookup(u.hostname, { all: true, verbatim: true });
  if (!results.length) {
    throw new Error(`push URL host did not resolve: ${u.hostname}`);
  }
  for (const r of results) {
    if (isNonGlobalIp(r.address)) {
      throw new Error(
        `push URL resolves to non-public address ${r.address} (${u.hostname})`,
      );
    }
  }
}
