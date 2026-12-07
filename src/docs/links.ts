import type { AtelierDocument } from "../types.js";
import { renderDocument } from "./parse.js";

/** Match `- inspired: [ID](...)` / `- duplicated_by: [ID](...)` style lines. */
const LINK_LINE_RE =
  /^-\s*(inspired|duplicated_by)\s*:\s*\[([^\]]+)\]\(([^)]+)\)\s*$/;

export type LinkRelation = "inspired" | "duplicated_by";

export type ParsedLinkLine = {
  relation: LinkRelation;
  id: string;
  href: string;
  raw: string;
};

export function parseLinkLines(linksSection: string): ParsedLinkLine[] {
  const out: ParsedLinkLine[] = [];
  for (const raw of linksSection.split(/\r?\n/)) {
    const m = LINK_LINE_RE.exec(raw.trim());
    if (!m) continue;
    out.push({
      relation: m[1] as LinkRelation,
      id: m[2],
      href: m[3],
      raw: raw.trim(),
    });
  }
  return out;
}

export function linkLine(
  relation: LinkRelation,
  id: string,
  kind = "work",
): string {
  const href = kind === "team" ? `../teams/${id}.md` : `../work/${id}.md`;
  return `- ${relation}: [${id}](${href})`;
}

export function hasLinkLine(
  linksSection: string,
  relation: LinkRelation,
  id: string,
): boolean {
  return parseLinkLines(linksSection).some(
    (l) => l.relation === relation && l.id === id,
  );
}

/** Append a reciprocal link line if missing (idempotent). */
export function appendReciprocalLink(
  doc: AtelierDocument,
  relation: LinkRelation,
  id: string,
  kind = "work",
): string {
  const line = linkLine(relation, id, kind);
  if (hasLinkLine(doc.body.links, relation, id)) {
    return renderDocument(doc.frontmatter, doc.body);
  }
  const links = doc.body.links.trim();
  const body = {
    ...doc.body,
    links: links ? `${links}\n${line}` : line,
  };
  return renderDocument(doc.frontmatter, body);
}

/** Remove reciprocal link lines pointing at `id` for the given relation. */
export function removeReciprocalLink(
  doc: AtelierDocument,
  relation: LinkRelation,
  id: string,
): string {
  const lines = doc.body.links.split(/\r?\n/);
  const kept = lines.filter((line) => {
    const m = LINK_LINE_RE.exec(line.trim());
    if (!m) return true;
    return !(m[1] === relation && m[2] === id);
  });
  // trim trailing empties but keep a single blank if section had content
  while (kept.length && kept[kept.length - 1].trim() === "") kept.pop();
  const body = { ...doc.body, links: kept.join("\n") };
  return renderDocument(doc.frontmatter, body);
}

/** Extract work/team ids referenced from markdown link hrefs in Links. */
export function extractInternalIds(linksSection: string): string[] {
  const ids = new Set<string>();
  const hrefRe = /\]\(([^)]+)\)/g;
  for (const match of linksSection.matchAll(hrefRe)) {
    const href = match[1];
    const file = /(?:^|\/)((?:work|teams)\/([^/]+)\.md)$/.exec(href);
    if (file) ids.add(file[2]);
    else if (/^[A-Za-z0-9_-]+$/.test(href)) ids.add(href);
  }
  for (const l of parseLinkLines(linksSection)) ids.add(l.id);
  return [...ids];
}

/** Match `- member: <actor>` lines in team Links (membership roster). */
const MEMBER_LINE_RE = /^-\s*member\s*:\s*(\S+)\s*$/;

export function memberLine(actor: string): string {
  return `- member: ${actor}`;
}

export function parseMembers(linksSection: string): string[] {
  const out: string[] = [];
  for (const raw of linksSection.split(/\r?\n/)) {
    const m = MEMBER_LINE_RE.exec(raw.trim());
    if (m) out.push(m[1]);
  }
  return out;
}

export function hasMember(linksSection: string, actor: string): boolean {
  return parseMembers(linksSection).includes(actor);
}

/** Append `- member: <actor>` if missing (idempotent). Returns updated raw markdown. */
export function appendMember(doc: AtelierDocument, actor: string): string {
  if (hasMember(doc.body.links, actor)) {
    return renderDocument(doc.frontmatter, doc.body);
  }
  const line = memberLine(actor);
  const links = doc.body.links.trim();
  const body = {
    ...doc.body,
    links: links ? `${links}\n${line}` : line,
  };
  return renderDocument(doc.frontmatter, body);
}
