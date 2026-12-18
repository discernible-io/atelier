/** Abstract store used by the gate; local bare git or forge-backed remotes. */

export type FileChange = { path: string; content: string | null };

export type HistoryEntry = {
  sha: string;
  at: string;
  message: string;
  actor?: string;
  /** The commit carries a `Filesign:` trailer (fruit-femur-flag round 3:
   * history rows omitted the feed's attested flag entirely). */
  attested?: boolean;
};

/** Per-commit changed path from --name-status (rename detection off: A/M/D only). */
export type CommitChange = { status: "A" | "M" | "D"; path: string };

/** One first-parent main commit — the gate's global append-only event record. */
export type CommitLogEntry = {
  sha: string;
  at: string;
  message: string;
  actor?: string;
  /** Number of parents (2 = merge commit, e.g. a proposal promotion). */
  parents: number;
  changes: CommitChange[];
};

export interface RepoStore {
  readonly bareDir: string;
  initIfNeeded(): void;
  /** Remove leftover atelier-gate.allow from a crashed gate push. */
  clearStaleGateAllow(): void;
  tipSha(): string;
  /**
   * Shared SoT tip for multi-replica readiness: bare HEAD (local) or
   * origin/main (forge) without fetching. Compare to tipSha(); sync when behind.
   */
  upstreamTipSha(): string;
  syncFromBare(): void;
  /**
   * Sync from bare, then CAS-check baseSha against the fresh tip. Mutations
   * call this BEFORE reading piece state so ops compute from post-sync
   * content (anti lost-update). Returns the fresh tip.
   */
  syncAndCheck(baseSha?: string): string;
  listMarkdownFiles(): string[];
  readFile(relPath: string): string | null;
  writeFiles(
    changes: FileChange[],
    message: string,
    actor: string,
    baseSha: string,
    /** Optional extra trailer line appended after the Actor trailer (e.g. Filesign). */
    trailer?: string,
  ): string;
  /**
   * Single critical section for gate mutations: sync → CAS-check →
   * `fn` reads state + validates + returns changes → write → commit, all
   * under ONE lock acquisition. Validation runs on post-sync state under
   * the lock (no stale-read window between the CAS check and the commit).
   * `fn` must be synchronous and store-only.
   */
  commitUnderLock<T>(
    baseSha: string | undefined,
    actor: string,
    fn: (store: RepoStore) => {
      changes: FileChange[];
      message: string;
      trailer?: string;
      result: T;
    },
  ): { sha: string; result: T };
  /** Bounded path history from git log (newest first). */
  pathHistory(relPath: string, limit?: number): HistoryEntry[];
  /**
   * Paged path history: commits touching relPath OLDER than `before`
   * (exclusive — pass the oldest sha of the previous page). Newest first.
   */
  pathHistoryBefore(
    relPath: string,
    before: string,
    limit?: number,
  ): HistoryEntry[];
  /**
   * Global first-parent commit log on main, newest first, with per-commit
   * changed paths. This is the gate's append-only ordered event record:
   * every mutation is exactly one commit with an `Actor:` trailer.
   */
  logCommits(opts?: {
    sinceSha?: string;
    maxCommits?: number;
  }): CommitLogEntry[];
  /** Doc paths whose commit history includes a commit by the given actor. */
  pathsTouchedByActor(actor: string, maxCommits?: number): string[];
  /** Blob content of a path at a commit (accepts `sha` or `sha^`); null when absent. */
  showFile(sha: string, relPath: string): string | null;
  /** Unified diff of a path between two commits (empty string when no change). */
  diffPaths(fromSha: string, toSha: string, relPath: string): string;
  /** Unified diff of a path between two commits (empty string when no change). */
  diffPaths(fromSha: string, toSha: string, relPath: string): string;
  /** True when sha resolves and is an ancestor of (or equal to) the current main tip. */
  isAncestorOfTip(sha: string): boolean;
  /** Oldest first-parent commit sha on main (rewind boundary for the feed). */
  oldestSha(): string;
  /**
   * Install/update pre-receive hook that execs the shared policy CLI
   * (absolute path to pre-receive-cli entry).
   */
  installPreReceiveHook(cliAbsolutePath: string, runner?: string): void;
  /** Write bare-repo ATELIER_USERS allowlist file consumed by pre-receive. */
  writeUsersAllowlist(users: string[]): void;
  /** Promote an agent proposal ref into main via fast-forward or merge commit. */
  promoteProposal(
    ref: string,
    actor: string,
    baseSha: string,
    message: string,
  ): string;
  /** List refs under refs/heads/agent/ */
  listProposalRefs(actorFilter?: string): string[];
  /**
   * Reconcile worktree drift (out-of-band changes): tombstone-commit
   * deletions, reset other drift to origin/main. Returns what it did.
   */
  reconcile(): { tombstoned: string[]; reset: boolean };
  /** Optional real-time feed hook: fired after a NEW commit lands on main. */
  onCommit?: (sha: string) => void;
}
