import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parseMembers } from "../docs/links.js";
import { parsePiece } from "../docs/parse.js";
import { logger } from "../logging/logger.js";
import { type Frontmatter, GateError } from "../types.js";
import {
  EMPTY_TREE_SHA,
  ZERO_SHA,
  validateAgentTreeDelta,
} from "./content-policy.js";
import { storeLockPath, withStoreLock } from "./store-lock.js";
import type {
  CommitChange,
  CommitLogEntry,
  FileChange,
  HistoryEntry,
  RepoStore,
} from "./types.js";

/** Bare-repo marker authorizing a single gate push to main (token contents). */
const GATE_ALLOW_FILE = "atelier-gate.allow";

export type GitStoreConfig = {
  bareDir: string;
  workTree: string;
  authorName?: string;
  authorEmail?: string;
  /** Optional origin URL override (forge backends). */
  remoteUrl?: string;
};

/** spawnSync stdout/stderr cap. Node's 1 MiB default silently killed the
 * feed's full-history walks once the canonical crossed ~1MB of log output
 * (962-piece boot migration) — logCommits' throw→catch path then returned
 * an EMPTY window: feed, push ticks and attestations all went blind while
 * the store stayed healthy. 64 MiB covers max-count walks with large
 * messages; small calls never allocate near the cap. */
const GIT_MAX_BUFFER = 64 * 1024 * 1024;

function runGit(
  args: string[],
  opts: { cwd?: string; env?: NodeJS.ProcessEnv; input?: string },
): string {
  const res = spawnSync("git", args, {
    cwd: opts.cwd,
    env: { ...process.env, ...opts.env },
    encoding: "utf8",
    input: opts.input,
    maxBuffer: GIT_MAX_BUFFER,
  });
  if (res.status !== 0) {
    const err = (res.stderr || res.stdout || "git failed").trim();
    throw new GateError("cas_conflict", err, 409);
  }
  return (res.stdout || "").trim();
}

export class GitStore implements RepoStore {
  constructor(private readonly cfg: GitStoreConfig) {}

  /**
   * Optional commit hook — invoked after a NEW commit lands on main
   * (never for no-op writes). The feed pusher uses it for real-time
   * dispatch; the callback must not block the write path.
   */
  onCommit?: (sha: string) => void;

  get bareDir() {
    return this.cfg.bareDir;
  }

  get workTree() {
    return this.cfg.workTree;
  }

  /** Shared SoT lock (beside bareDir) — serializes mutate paths across processes. */
  private locked<T>(fn: () => T): T {
    return withStoreLock(storeLockPath(this.cfg.bareDir), fn);
  }

  /** CAS gate: the client's base_sha must be the FRESH post-sync tip. */
  private casCheck(baseSha: string | undefined, tip: string): void {
    if (baseSha && tip && baseSha !== tip) {
      throw new GateError(
        "cas_conflict",
        `version conflict — the store changed since you looked (you expected ${baseSha}, latest is ${tip}): re-read the piece and retry; your change was NOT applied. If the gate just booted (boot repairs commit on startup), simply re-tip and retry`,
        409,
      );
    }
  }

  /** Materialize file changes into the worktree (lock holder only). */
  private writeFileChanges(changes: FileChange[]): void {
    for (const ch of changes) {
      if (!ch.path.endsWith(".md")) {
        throw new GateError("invalid_piece", "only .md paths allowed");
      }
      const full = path.join(this.cfg.workTree, ch.path);
      if (ch.content === null) {
        if (fs.existsSync(full)) fs.unlinkSync(full);
      } else {
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, ch.content, "utf8");
      }
    }
  }

  initIfNeeded(): void {
    fs.mkdirSync(this.cfg.bareDir, { recursive: true });
    fs.mkdirSync(path.dirname(this.cfg.workTree), { recursive: true });
    this.clearStaleGateAllow();
    if (!fs.existsSync(path.join(this.cfg.bareDir, "HEAD"))) {
      runGit(["init", "--bare", this.cfg.bareDir], {});
      // default branch main
      try {
        runGit(["symbolic-ref", "HEAD", "refs/heads/main"], {
          cwd: this.cfg.bareDir,
        });
      } catch {
        /* older git */
      }
    }
    if (!fs.existsSync(path.join(this.cfg.workTree, ".git"))) {
      if (fs.existsSync(this.cfg.workTree)) {
        fs.rmSync(this.cfg.workTree, { recursive: true, force: true });
      }
      runGit(["clone", this.cfg.bareDir, this.cfg.workTree], {});
    }
    if (this.cfg.remoteUrl) {
      this.ensureRemote(this.cfg.remoteUrl);
    }
    const tip = this.safeTip();
    if (!tip) {
      const readme = path.join(this.cfg.workTree, "README.md");
      fs.writeFileSync(
        readme,
        "# atelier\n\nCanonical markdown work store.\n",
        "utf8",
      );
      this.commitAll("chore: seed empty store", "atelier");
    } else {
      this.syncFromBare();
    }
  }

  private ensureRemote(url: string): void {
    const remotes = runGit(["remote"], { cwd: this.cfg.workTree });
    if (!remotes.split("\n").includes("origin")) {
      runGit(["remote", "add", "origin", url], { cwd: this.cfg.workTree });
    } else {
      runGit(["remote", "set-url", "origin", url], { cwd: this.cfg.workTree });
    }
  }

  private safeTip(): string {
    try {
      return runGit(["rev-parse", "HEAD"], { cwd: this.cfg.workTree });
    } catch {
      return "";
    }
  }

  private gitEnv(
    actor: string,
    opts?: { gatePushToken?: string },
  ): NodeJS.ProcessEnv {
    const name = this.cfg.authorName || "atelier-gate";
    const email = this.cfg.authorEmail || "atelier@local";
    // Gate authority is token-bound atelier-gate.allow + ATELIER_GATE_PUSH_TOKEN.
    const env: NodeJS.ProcessEnv = {
      GIT_AUTHOR_NAME: name,
      GIT_AUTHOR_EMAIL: email,
      GIT_COMMITTER_NAME: name,
      GIT_COMMITTER_EMAIL: email,
      ATELIER_ACTOR: actor,
    };
    if (opts?.gatePushToken) {
      env.ATELIER_GATE_PUSH_TOKEN = opts.gatePushToken;
    }
    return env;
  }

  /** Remove leftover atelier-gate.allow (crash / failed unlink). Safe at boot. */
  clearStaleGateAllow(): void {
    const allow = path.join(this.cfg.bareDir, GATE_ALLOW_FILE);
    try {
      if (fs.existsSync(allow)) {
        fs.unlinkSync(allow);
        logger.info("cleared stale atelier-gate.allow", {
          component: "git",
          operation: "store.clearStaleGateAllow",
          sourceId: "git/store",
          result: "success",
        });
      }
    } catch (e) {
      logger.warn("failed to clear stale atelier-gate.allow", {
        component: "git",
        operation: "store.clearStaleGateAllow",
        sourceId: "git/store",
        result: "failure",
        resultText: e instanceof Error ? e.message : String(e),
      });
    }
  }

  tipSha(): string {
    return this.safeTip();
  }

  /**
   * Shared source-of-truth tip for multi-replica readiness. Local: bare HEAD
   * (cheap, no fetch). Forge: origin/main as last fetched. Callers compare to
   * tipSha() and syncFromBare() only when behind.
   */
  upstreamTipSha(): string {
    try {
      return runGit(["rev-parse", "HEAD"], { cwd: this.cfg.bareDir });
    } catch {
      /* bare empty or not yet initialized */
    }
    try {
      return runGit(["rev-parse", "origin/main"], { cwd: this.cfg.workTree });
    } catch {
      try {
        return runGit(["rev-parse", "origin/master"], {
          cwd: this.cfg.workTree,
        });
      } catch {
        return this.tipSha();
      }
    }
  }

  /**
   * Sync the worktree from the bare repo, then CAS-check baseSha against the
   * FRESH tip. Mutations must call this BEFORE reading piece state, so ops
   * are computed from post-sync content — a stale read can otherwise render
   * and commit over newer commits with a passing CAS (silent lost-update,
   * the "phantom claim" bug class).
   */
  syncAndCheck(baseSha?: string): string {
    return this.locked(() => {
      this.syncFromBare();
      const tip = this.tipSha();
      this.casCheck(baseSha, tip);
      return tip;
    });
  }

  syncFromBare(): void {
    runGit(["fetch", "origin"], { cwd: this.cfg.workTree });
    const res = spawnSync("git", ["rev-parse", "--verify", "origin/main"], {
      cwd: this.cfg.workTree,
      encoding: "utf8",
      maxBuffer: GIT_MAX_BUFFER,
    });
    if (res.status === 0) {
      runGit(["checkout", "-B", "main", "origin/main"], {
        cwd: this.cfg.workTree,
      });
      return;
    }
    const master = spawnSync(
      "git",
      ["rev-parse", "--verify", "origin/master"],
      { cwd: this.cfg.workTree, encoding: "utf8", maxBuffer: GIT_MAX_BUFFER },
    );
    if (master.status === 0) {
      runGit(["checkout", "-B", "main", "origin/master"], {
        cwd: this.cfg.workTree,
      });
    }
  }

  listMarkdownFiles(): string[] {
    const out: string[] = [];
    const walk = (dir: string, rel = "") => {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        if (ent.name === ".git") continue;
        const r = rel ? `${rel}/${ent.name}` : ent.name;
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) walk(full, r);
        else if (ent.isFile() && r.endsWith(".md") && r !== "README.md") {
          out.push(r.replace(/\\/g, "/"));
        }
      }
    };
    walk(this.cfg.workTree);
    return out.sort();
  }

  readFile(relPath: string): string | null {
    const full = path.join(this.cfg.workTree, relPath);
    if (!fs.existsSync(full)) return null;
    return fs.readFileSync(full, "utf8");
  }

  writeFiles(
    changes: FileChange[],
    message: string,
    actor: string,
    baseSha: string,
    trailer?: string,
  ): string {
    return this.locked(() => {
      this.syncFromBare();
      const tip = this.tipSha();
      this.casCheck(baseSha, tip);
      this.writeFileChanges(changes);
      return this.commitAll(message, actor, trailer);
    });
  }

  /**
   * THE mutation critical section (one lock acquisition, one sync):
   * sync → CAS-check → fn reads state + validates + returns changes →
   * write → commit. Validation therefore runs on post-sync state UNDER the
   * lock — no stale-read window between the CAS check and the commit, and
   * no double sync per mutation.
   *
   * `fn` must be synchronous and store-only (no network, no awaits): the
   * whole point is that nothing can interleave between validation and
   * commit. Zero-change results (idempotent writes) return the current tip
   * without a commit.
   */
  commitUnderLock<T>(
    baseSha: string | undefined,
    actor: string,
    fn: (store: GitStore) => {
      changes: FileChange[];
      message: string;
      trailer?: string;
      result: T;
    },
  ): { sha: string; result: T } {
    return this.locked(() => {
      this.syncFromBare();
      const tip = this.tipSha();
      this.casCheck(baseSha, tip);
      const { changes, message, trailer, result } = fn(this);
      this.writeFileChanges(changes);
      const sha = this.commitAll(message, actor, trailer);
      return { sha, result };
    });
  }

  pathHistory(relPath: string, limit = 20): HistoryEntry[] {
    const n = Math.max(1, Math.min(limit, 100));
    // %B (full body) so the `Actor:` commit trailer is parseable — the
    // subject alone never contains it, which left history commits
    // unattributed (bug: /v1/history commits had no actor).
    const format = "%H%x09%cI%x09%s%x09%b%x1e";
    let out: string;
    try {
      out = runGit(["log", `-n${n}`, `--format=${format}`, "--", relPath], {
        cwd: this.cfg.workTree,
      });
    } catch {
      return [];
    }
    if (!out) return [];
    return out
      .split("\x1e")
      .filter((rec) => rec.trim().length > 0)
      .map((record) => {
        const parts = record.replace(/^\n/, "").split("\t");
        const sha = parts[0] ?? "";
        const at = parts[1] ?? "";
        const message = parts[2] ?? "";
        const body = parts.slice(3).join("\t");
        const actorMatch = /Actor:\s*(\S+)/.exec(body);
        return {
          sha,
          at,
          message,
          ...(actorMatch ? { actor: actorMatch[1] } : {}),
          // Same attested rule as the feed projection: the commit body
          // carries a `Filesign:` trailer (verify via /attestations).
          ...(body.includes("\nFilesign: ") ? { attested: true } : {}),
        };
      });
  }

  pathHistoryBefore(
    relPath: string,
    before: string,
    limit = 20,
  ): HistoryEntry[] {
    if (!/^[0-9a-f]{7,40}$/.test(before)) return [];
    const n = Math.max(1, Math.min(limit, 100));
    const format = "%H%x09%cI%x09%s%x09%b%x1e";
    let out: string;
    try {
      // Commits touching the path that are OLDER than `before` (exclusive):
      // walk from before's first parent.
      out = runGit(
        ["log", `-n${n}`, `--format=${format}`, `${before}^`, "--", relPath],
        { cwd: this.cfg.workTree },
      );
    } catch {
      return []; // before is the first commit — nothing older
    }
    if (!out) return [];
    return out
      .split("\x1e")
      .filter((rec) => rec.trim().length > 0)
      .map((record) => {
        const parts = record.replace(/^\n/, "").split("\t");
        const sha = parts[0] ?? "";
        const at = parts[1] ?? "";
        const message = parts[2] ?? "";
        const body = parts.slice(3).join("\t");
        const actorMatch = /Actor:\s*(\S+)/.exec(body);
        return {
          sha,
          at,
          message,
          ...(actorMatch ? { actor: actorMatch[1] } : {}),
          // Same attested rule as the feed projection: the commit body
          // carries a `Filesign:` trailer (verify via /attestations).
          ...(body.includes("\nFilesign: ") ? { attested: true } : {}),
        };
      });
  }

  /**
   * Parse `git log --first-parent --name-status` blocks. Format places
   * sha/date/body between block starts and a FEED_END marker; merge commits
   * report their delta vs first parent (what actually landed on main).
   *
   * Fast path: when `sinceSha` is a sha-shaped cursor, the window is bounded
   * by git itself (`sinceSha..HEAD`) instead of parsing up to maxCommits and
   * slicing in memory — O(window) instead of O(history) per feed/push read.
   * Falls back to the full walk when the cursor is missing/unknown (rewind
   * semantics unchanged: callers treat "cursor never seen" as full window).
   */
  private logCache: { key: string; entries: CommitLogEntry[] } | null = null;

  logCommits(
    opts: { sinceSha?: string; maxCommits?: number } = {},
  ): CommitLogEntry[] {
    const max = Math.max(1, Math.min(opts.maxCommits ?? 5000, 20_000));
    // 3.0.0 tip-keyed memo (duo-scam-cozy on the hot read path): the full
    // walk is O(history) output, and between commits — the common case —
    // callers (feed bootstrap, pathsTouchedByActor, attestations, health)
    // re-project the same walk over and over. Cache keyed on tip:max;
    // commits only append, so any tip move invalidates. The bounded
    // `since..HEAD` fast path bypasses the cache (output depends on `since`).
    if (!opts.sinceSha) {
      try {
        const key = `${this.tipSha()}:${max}`;
        if (this.logCache && this.logCache.key === key) {
          return this.logCache.entries;
        }
        const entries = this.walkLog(max);
        this.logCache = { key, entries };
        return entries;
      } catch {
        /* tipSha unavailable — fall through to the direct walk */
      }
    }

    // Fast path: bounded walk when the cursor is sha-shaped and known to git.
    const since = opts.sinceSha;
    if (since && /^[0-9a-f]{7,40}$/.test(since)) {
      try {
        return this.parseLog(
          runGit(["log", ...this.logFlags(max), `${since}..HEAD`, "--"], {
            cwd: this.cfg.workTree,
          }),
        );
      } catch {
        /* unknown cursor (GC'd / not an object) — fall through to full walk */
      }
    }

    const entries = this.walkLog(max);
    const window: CommitLogEntry[] = [];
    for (const e of entries) {
      if (e.sha === opts.sinceSha) break;
      window.push(e);
    }
    return window;
  }

  private logFlags(max: number): string[] {
    return [
      "--first-parent",
      "--diff-merges=first-parent",
      "--name-status",
      `--max-count=${max}`,
      "--format=%H%x09%aI%x09%P%x09%B%x09@@ATELIER_FEED_END@@",
    ];
  }

  /** Full newest-first walk + parse — the memoizable no-since path. */
  private walkLog(max: number): CommitLogEntry[] {
    let out: string;
    try {
      out = runGit(["log", ...this.logFlags(max), "--"], {
        cwd: this.cfg.workTree,
      });
    } catch {
      // Older git without --diff-merges: -m + --first-parent is equivalent.
      try {
        out = runGit(
          [
            "log",
            "--first-parent",
            "-m",
            "--name-status",
            `--max-count=${max}`,
            "--format=%H%x09%aI%x09%P%x09%B%x09@@ATELIER_FEED_END@@",
            "--",
          ],
          { cwd: this.cfg.workTree },
        );
      } catch {
        return [];
      }
    }
    return this.parseLog(out);
  }

  private parseLog(raw: string): CommitLogEntry[] {
    const END = "@@ATELIER_FEED_END@@";
    const entries: CommitLogEntry[] = [];
    let current: CommitLogEntry | null = null;
    let inChanges = false;
    const flush = () => {
      if (current) entries.push(current);
    };
    for (const line of raw.split("\n")) {
      if (line === `\t${END}`) {
        inChanges = true;
        continue;
      }
      if (/^[0-9a-f]{40}\t/.test(line)) {
        flush();
        inChanges = false;
        const [sha, at, parents = "", firstBody = ""] = line.split("\t");
        current = {
          sha,
          at,
          message: firstBody,
          parents: parents ? parents.split(" ").filter(Boolean).length : 1,
          changes: [],
        };
        continue;
      }
      if (!current) continue;
      if (inChanges) {
        const m = /^([AMD])\t(.+)$/.exec(line);
        if (m) {
          current.changes.push({
            status: m[1] as CommitChange["status"],
            path: m[2],
          });
        }
        continue;
      }
      current.message += (current.message ? "\n" : "") + line;
    }
    flush();

    for (const e of entries) {
      const actorMatch = /Actor:\s*(\S+)/.exec(e.message);
      if (actorMatch) e.actor = actorMatch[1];
    }
    return entries;
  }

  pathsTouchedByActor(actor: string, maxCommits = 20_000): string[] {
    const all = this.logCommits({ maxCommits });
    const paths = new Set<string>();
    for (const c of all) {
      if (c.actor !== actor) continue;
      for (const ch of c.changes) paths.add(ch.path);
    }
    return [...paths];
  }

  showFile(sha: string, relPath: string): string | null {
    try {
      return runGit(["show", `${sha}:${relPath}`], {
        cwd: this.cfg.workTree,
      });
    } catch {
      return null;
    }
  }

  /** Unified diff of a path between two commits (empty string when no change). */
  diffPaths(fromSha: string, toSha: string, relPath: string): string {
    try {
      return runGit(
        ["diff", "--no-color", `${fromSha}..${toSha}`, "--", relPath],
        { cwd: this.cfg.workTree },
      );
    } catch {
      return "";
    }
  }

  isAncestorOfTip(sha: string): boolean {
    if (!/^[0-9a-f]{7,40}$/.test(sha)) return false;
    const res = spawnSync("git", ["merge-base", "--is-ancestor", sha, "HEAD"], {
      cwd: this.cfg.workTree,
      encoding: "utf8",
      maxBuffer: GIT_MAX_BUFFER,
    });
    return res.status === 0;
  }

  oldestSha(): string {
    try {
      const out = runGit(
        ["log", "--first-parent", "--format=%H", "--max-count=20000"],
        { cwd: this.cfg.workTree },
      );
      const lines = out.split("\n").filter(Boolean);
      return lines.length ? lines[lines.length - 1] : "";
    } catch {
      return "";
    }
  }

  /**
   * Reconcile worktree drift (out-of-band file changes) so awareness never
   * trails: committed deletions become tombstone commits (the feed carries
   * them); any other drift (unauthorized edits/untracked files) is reset to
   * origin/main. Safe in-process: gate writes are synchronous, so drift can
   * only be genuinely out-of-band. Returns what it did.
   */
  reconcile(): { tombstoned: string[]; reset: boolean } {
    return this.locked(() => {
      const status = runGit(["status", "--porcelain"], {
        cwd: this.cfg.workTree,
      });
      if (!status) return { tombstoned: [], reset: false };

      const deleted: string[] = [];
      for (const line of status.split("\n").filter(Boolean)) {
        const m = /^\s*D\s+(.+)$/.exec(line);
        if (m && /(^|\/)(work|teams)\/.+\.md$/.test(m[1].trim())) {
          deleted.push(m[1].trim());
        }
      }

      if (deleted.length) {
        runGit(["add", "-A", "--", ...deleted], { cwd: this.cfg.workTree });
        this.commitAll(
          `tombstone: record out-of-band deletion of ${deleted.length} doc(s) (reconciled at read)\n\nActor: atelier`,
          "atelier",
        );
      }

      const rest = runGit(["status", "--porcelain"], {
        cwd: this.cfg.workTree,
      });
      let reset = false;
      if (rest) {
        // Uncommitted content edits are not authorized writes: the gate is the
        // sole writer and always commits. Reset working tree to HEAD — NOT
        // origin/main (origin may be behind the just-made tombstone commit;
        // resetting to it would resurrect deleted docs).
        runGit(["reset", "--hard", "HEAD"], {
          cwd: this.cfg.workTree,
          env: this.gitEnv("atelier"),
        });
        runGit(["clean", "-fd"], { cwd: this.cfg.workTree });
        reset = true;
      }
      if (deleted.length || reset) {
        logger.warn("worktree drift reconciled", {
          component: "git",
          operation: "store.reconcile",
          sourceId: "git/store",
          result: "success",
          resultText: `tombstoned=${deleted.length} reset=${reset}`,
        });
      }
      return { tombstoned: deleted, reset };
    });
  }

  installPreReceiveHook(cliAbsolutePath: string, runner = "node"): void {
    const hooksDir = path.join(this.cfg.bareDir, "hooks");
    fs.mkdirSync(hooksDir, { recursive: true });
    const dest = path.join(hooksDir, "pre-receive");
    const script = `#!/bin/sh
# Generated by atelier gate — policy lives in src/git/pre-receive-policy.ts
exec ${shellQuote(runner)} ${shellQuote(cliAbsolutePath)}
`;
    fs.writeFileSync(dest, script, { mode: 0o755 });
  }

  writeUsersAllowlist(users: string[]): void {
    const cleaned = users.map((u) => u.trim()).filter(Boolean);
    fs.mkdirSync(this.cfg.bareDir, { recursive: true });
    fs.writeFileSync(
      path.join(this.cfg.bareDir, "atelier-users"),
      `${cleaned.join(",")}\n`,
      "utf8",
    );
  }

  listProposalRefs(actorFilter?: string): string[] {
    let out: string;
    try {
      out = runGit(
        ["for-each-ref", "--format=%(refname)", "refs/heads/agent"],
        {
          cwd: this.cfg.bareDir,
        },
      );
    } catch {
      return [];
    }
    const refs = out.split("\n").filter(Boolean);
    if (!actorFilter) return refs;
    const prefix = `refs/heads/agent/${actorFilter}/`;
    return refs.filter((r) => r.startsWith(prefix));
  }

  promoteProposal(
    ref: string,
    actor: string,
    baseSha: string,
    message: string,
  ): string {
    const normalized = ref.startsWith("refs/") ? ref : `refs/heads/${ref}`;
    const actorMatch = /^refs\/heads\/agent\/([^/]+)\/.+/.exec(normalized);
    if (!actorMatch || actorMatch[1] !== actor) {
      throw new GateError(
        "forbidden",
        `only refs/heads/agent/${actor}/* may be promoted by ${actor}`,
        403,
      );
    }
    return this.locked(() => {
      this.syncFromBare();
      const tip = this.tipSha();
      this.casCheck(baseSha, tip);

      let proposalSha: string;
      try {
        proposalSha = runGit(["rev-parse", normalized], {
          cwd: this.cfg.bareDir,
        });
      } catch {
        throw new GateError(
          "not_found",
          `proposal ref ${normalized} not found`,
          404,
        );
      }

      const content = validateAgentTreeDelta(tip || ZERO_SHA, proposalSha, {
        cwd: this.cfg.bareDir,
      });
      if (!content.ok) {
        throw new GateError("forbidden", content.message, 403);
      }

      const tipBeforeMerge = tip;
      runGit(
        [
          "merge",
          "--no-ff",
          "-m",
          `${message}\n\nActor: ${actor}`,
          proposalSha,
        ],
        {
          cwd: this.cfg.workTree,
          env: this.gitEnv(actor),
        },
      );
      this.assertPromotedDocs(actor, tipBeforeMerge);
      runGit(["branch", "-M", "main"], { cwd: this.cfg.workTree });
      this.pushMain(actor);
      const sha = this.tipSha();
      // Real-time feed dispatch (fire-and-forget; never blocks the write).
      if (this.onCommit) {
        try {
          this.onCommit(sha);
        } catch (e) {
          logger.warn("onCommit hook failed", {
            component: "git",
            operation: "store.onCommit",
            sourceId: "git/store",
            result: "failure",
            resultText: e instanceof Error ? e.message : String(e),
          });
        }
      }
      return sha;
    });
  }

  /**
   * After merge, reject forged ownership/approval/events and duplicate ids
   * before publishing to canonical main.
   */
  private assertPromotedDocs(actor: string, baseSha: string): void {
    const against = baseSha || EMPTY_TREE_SHA;
    let changed = "";
    try {
      changed = runGit(
        ["diff", "--name-only", "--diff-filter=ACMR", against, "HEAD"],
        { cwd: this.cfg.workTree },
      );
    } catch {
      changed = "";
    }
    const paths = changed
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean);

    for (const p of paths) {
      if (!p.endsWith(".md")) {
        throw new GateError(
          "forbidden",
          `atelier: path not allowed in agent proposal: ${p}`,
          403,
        );
      }
      if (!p.startsWith("work/") && !p.startsWith("teams/")) {
        // Allow gate-owned meta/README only if unchanged from tip; changed
        // non-work/teams paths from a proposal are rejected.
        if (p === "README.md" || p.startsWith("meta/")) {
          throw new GateError(
            "forbidden",
            `atelier: path not allowed in agent proposal: ${p}`,
            403,
          );
        }
        throw new GateError(
          "forbidden",
          `atelier: path not allowed in agent proposal: ${p}`,
          403,
        );
      }
    }

    for (const p of paths) {
      if (!p.startsWith("work/") && !p.startsWith("teams/")) continue;
      const raw = this.readFile(p);
      if (raw === null) continue;
      let fm: Frontmatter;
      try {
        fm = parsePiece(p, raw).frontmatter;
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        throw new GateError(
          "invalid_piece",
          `promoted ${p} failed parse: ${msg}`,
        );
      }
      let baseRaw: string | null = null;
      let baseFm: Frontmatter | null = null;
      if (baseSha) {
        try {
          baseRaw = runGit(["show", `${baseSha}:${p}`], {
            cwd: this.cfg.workTree,
          });
          baseFm = parsePiece(p, baseRaw).frontmatter;
        } catch {
          baseRaw = null;
          baseFm = null;
        }
      }
      assertFrontmatterProvenance(actor, fm, baseFm);
      assertPromotedBody(actor, p, raw, baseRaw);
    }

    const byId = new Map<string, string>();
    for (const p of this.listMarkdownFiles()) {
      if (!p.startsWith("work/") && !p.startsWith("teams/")) continue;
      const raw = this.readFile(p);
      if (raw === null) continue;
      let id: string;
      try {
        id = parsePiece(p, raw).frontmatter.id;
      } catch {
        continue;
      }
      const prior = byId.get(id);
      if (prior && prior !== p) {
        throw new GateError(
          "invalid_piece",
          `duplicate piece id ${id} at ${prior} and ${p}`,
        );
      }
      byId.set(id, p);
    }
  }

  private withGateAllow<T>(token: string, fn: () => T): T {
    const allow = path.join(this.cfg.bareDir, GATE_ALLOW_FILE);
    fs.writeFileSync(allow, `${token}\n`, "utf8");
    try {
      return fn();
    } finally {
      try {
        fs.unlinkSync(allow);
      } catch {
        /* ignore */
      }
    }
  }

  private pushMain(actor: string): void {
    const token = randomBytes(32).toString("hex");
    this.withGateAllow(token, () => {
      runGit(["push", "-u", "origin", "HEAD:main"], {
        cwd: this.cfg.workTree,
        env: this.gitEnv(actor, { gatePushToken: token }),
      });
    });
  }

  private commitAll(message: string, actor: string, trailer?: string): string {
    runGit(["add", "-A"], { cwd: this.cfg.workTree });
    const status = runGit(["status", "--porcelain"], {
      cwd: this.cfg.workTree,
    });
    if (!status) return this.tipSha();

    const msg = `${message}\n\nActor: ${actor}${trailer ? `\n${trailer}` : ""}`;
    runGit(["commit", "-m", msg], {
      cwd: this.cfg.workTree,
      env: this.gitEnv(actor),
    });
    runGit(["branch", "-M", "main"], { cwd: this.cfg.workTree });
    this.pushMain(actor);
    const sha = this.tipSha();
    // Real-time feed dispatch (fire-and-forget; never blocks the write).
    if (this.onCommit) {
      try {
        this.onCommit(sha);
      } catch (e) {
        logger.warn("onCommit hook failed", {
          component: "git",
          operation: "store.onCommit",
          sourceId: "git/store",
          result: "failure",
          resultText: e instanceof Error ? e.message : String(e),
        });
      }
    }
    return sha;
  }
}

function createLocalStore(cfg: GitStoreConfig): GitStore {
  return new GitStore(cfg);
}

function eventKey(e: { at: string; by: string; type: string }): string {
  return `${e.at}|${e.by}|${e.type}`;
}

/**
 * Promoted markdown bodies must not rewrite another principal's content.
 * Teams: only adding `- member: <promoter>` is allowed without owning the team.
 * Work (and other team body edits): promoter must own the pre-merge piece.
 */
export function assertPromotedBody(
  actor: string,
  relPath: string,
  raw: string,
  baseRaw: string | null,
): void {
  if (baseRaw === null) {
    // New file in the proposal — frontmatter provenance already constrains owner.
    return;
  }
  const next = parsePiece(relPath, raw);
  const base = parsePiece(relPath, baseRaw);
  const bodyChanged =
    next.body.summary !== base.body.summary ||
    next.body.successCriteria !== base.body.successCriteria ||
    next.body.notes !== base.body.notes ||
    next.body.links !== base.body.links;
  if (!bodyChanged) return;

  if (relPath.startsWith("teams/")) {
    const baseMembers = new Set(parseMembers(base.body.links));
    const nextMembers = parseMembers(next.body.links);
    const added = nextMembers.filter((m) => !baseMembers.has(m));
    const removed = [...baseMembers].filter((m) => !nextMembers.includes(m));
    const nonMemberBodyChanged =
      next.body.summary !== base.body.summary ||
      next.body.successCriteria !== base.body.successCriteria ||
      next.body.notes !== base.body.notes;
    // Strip member lines and compare remaining Links (inspired/etc.).
    const stripMembers = (links: string) =>
      links
        .split(/\r?\n/)
        .map((l) => l.trimEnd())
        .filter((l) => l.trim() && !/^-\s*member\s*:/i.test(l.trim()))
        .join("\n");
    const otherLinksChanged =
      stripMembers(next.body.links) !== stripMembers(base.body.links);

    const selfJoinOnly =
      removed.length === 0 &&
      added.length === 1 &&
      added[0] === actor &&
      !nonMemberBodyChanged &&
      !otherLinksChanged;
    if (selfJoinOnly) return;

    const owner = base.frontmatter.owner;
    if (owner && owner === actor) return;
    throw new GateError(
      "forbidden",
      `promoted ${relPath}: body/membership changes must be a self-join (- member: ${actor}) or owned by the promoter`,
      403,
    );
  }

  const owner = base.frontmatter.owner;
  if (owner && owner === actor) return;
  if (!owner && next.frontmatter.owner === actor) return;
  throw new GateError(
    "forbidden",
    `promoted ${relPath}: cannot rewrite body of a piece not owned by ${actor}`,
    403,
  );
}

/** Promoted frontmatter must be attributable to the promoting actor. */
export function assertFrontmatterProvenance(
  actor: string,
  fm: Frontmatter,
  base: Frontmatter | null,
): void {
  const allowedOwners = new Set<string>(["", actor]);
  if (base) allowedOwners.add(base.owner);
  if (!allowedOwners.has(fm.owner)) {
    throw new GateError(
      "forbidden",
      `promoted owner '${fm.owner}' is not attributable to ${actor}`,
      403,
    );
  }

  const allowedApproved = new Set<string | null>([null, actor]);
  if (base) allowedApproved.add(base.approved_by);
  if (!allowedApproved.has(fm.approved_by)) {
    throw new GateError(
      "forbidden",
      `promoted approved_by '${fm.approved_by}' is not attributable to ${actor}`,
      403,
    );
  }

  if (base) {
    if (fm.rodit_id !== base.rodit_id) {
      throw new GateError(
        "forbidden",
        `promoted rodit_id may not change (was '${base.rodit_id}', got '${fm.rodit_id}')`,
        403,
      );
    }
  } else if (fm.rodit_id && fm.rodit_id !== actor) {
    throw new GateError(
      "forbidden",
      `promoted rodit_id '${fm.rodit_id}' must equal promoting actor ${actor}`,
      403,
    );
  }

  const baseKeys = new Set((base?.events ?? []).map(eventKey));
  for (const ev of fm.events) {
    if (baseKeys.has(eventKey(ev))) continue;
    if (ev.by !== actor) {
      throw new GateError(
        "forbidden",
        `promoted event by '${ev.by}' is not attributable to ${actor}`,
        403,
      );
    }
  }
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}
