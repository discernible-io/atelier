import type { AtelierPiece } from "../types.js";

/** Strip [topic] prefix for loose duplicate matching. */
export function normalizeSummaryForMatch(summary: string): string {
  return summary
    .replace(/^\[[^\]]+\]\s*/, "")
    .toLowerCase()
    .trim();
}

/** Warn (do not block) when an Open work on the same team looks like a duplicate. */
export function duplicateCreateWarnings(
  existing: AtelierPiece[],
  team: string,
  summary: string,
): string[] {
  const norm = normalizeSummaryForMatch(summary);
  if (!norm) return [];
  const openTeam = existing.filter(
    (d) =>
      d.frontmatter.kind === "work" &&
      d.frontmatter.status === "Open" &&
      d.frontmatter.team === team,
  );
  for (const d of openTeam) {
    const other = normalizeSummaryForMatch(d.body.summary);
    if (!other) continue;
    if (other === norm) {
      return [`possible_duplicate_open:${d.frontmatter.id}`];
    }
    const needle = norm.length >= 10 ? norm.slice(0, 10) : norm;
    if (needle.length >= 8 && other.includes(needle)) {
      return [`possible_duplicate_open:${d.frontmatter.id}`];
    }
  }
  return [];
}
