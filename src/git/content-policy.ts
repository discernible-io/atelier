/**
 * Shared agent-ref content rules for pre-receive and promote.
 * Agent proposals may only add/modify allowlisted markdown paths.
 */
import { spawnSync } from "node:child_process";

export const EMPTY_TREE_SHA = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
export const ZERO_SHA = "0000000000000000000000000000000000000000";
/** Max blob size for agent-pushed markdown (1 MiB). */
export const MAX_AGENT_BLOB_BYTES = 1_048_576;

export type ContentVerdict = { ok: true } | { ok: false; message: string };

/** Paths agents may introduce or modify under proposal refs. */
export function isAllowedAgentPath(relPath: string): boolean {
  const p = relPath.replace(/\\/g, "/").replace(/^\.\//, "");
  if (p.includes("..") || p.startsWith("/")) return false;
  return /^(work|teams)\/.+\.md$/.test(p);
}

export function validateAgentPath(relPath: string): ContentVerdict {
  if (!isAllowedAgentPath(relPath)) {
    return {
      ok: false,
      message: `atelier: path not allowed in agent proposal: ${relPath} (only work/**/*.md and teams/**/*.md)`,
    };
  }
  return { ok: true };
}

function runGit(
  args: string[],
  opts: { cwd?: string; env?: NodeJS.ProcessEnv },
): { ok: true; stdout: string } | { ok: false; stderr: string } {
  const res = spawnSync("git", args, {
    cwd: opts.cwd,
    env: { ...process.env, ...opts.env },
    encoding: "utf8",
  });
  if (res.status !== 0) {
    return {
      ok: false,
      stderr: (res.stderr || res.stdout || "git failed").trim(),
    };
  }
  return { ok: true, stdout: (res.stdout || "").trim() };
}

/**
 * Validate paths (and sizes) changed between oldSha and newSha for an agent ref.
 * When oldSha is zero/empty, compares against the empty tree.
 */
export function validateAgentTreeDelta(
  oldSha: string,
  newSha: string,
  opts: { gitDir?: string; cwd?: string },
): ContentVerdict {
  if (!newSha || newSha === ZERO_SHA) return { ok: true };
  const old = !oldSha || oldSha === ZERO_SHA ? EMPTY_TREE_SHA : oldSha;
  const env = opts.gitDir ? { GIT_DIR: opts.gitDir } : undefined;
  const cwd = opts.cwd;
  const listed = runGit(
    ["diff-tree", "-r", "--diff-filter=ACMR", "--name-only", old, newSha],
    { cwd, env },
  );
  if (!listed.ok) {
    return {
      ok: false,
      message: `atelier: cannot inspect proposal tree: ${listed.stderr}`,
    };
  }
  const paths = listed.stdout
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean);
  for (const p of paths) {
    const pathVerdict = validateAgentPath(p);
    if (!pathVerdict.ok) return pathVerdict;
    const sized = runGit(["cat-file", "-s", `${newSha}:${p}`], { cwd, env });
    if (!sized.ok) {
      return {
        ok: false,
        message: `atelier: cannot size blob ${p}: ${sized.stderr}`,
      };
    }
    const size = Number(sized.stdout);
    if (!Number.isFinite(size) || size > MAX_AGENT_BLOB_BYTES) {
      return {
        ok: false,
        message: `atelier: blob ${p} exceeds ${MAX_AGENT_BLOB_BYTES} bytes`,
      };
    }
  }
  return { ok: true };
}
