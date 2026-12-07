/** Abstract store used by the gate; local bare git or forge-backed remotes. */

export type FileChange = { path: string; content: string | null };

export type HistoryEntry = {
  sha: string;
  at: string;
  message: string;
  actor?: string;
};

export interface RepoStore {
  readonly bareDir: string;
  initIfNeeded(): void;
  tipSha(): string;
  syncFromBare(): void;
  listMarkdownFiles(): string[];
  readFile(relPath: string): string | null;
  writeFiles(
    changes: FileChange[],
    message: string,
    actor: string,
    baseSha: string,
  ): string;
  /** Bounded path history from git log (newest first). */
  pathHistory(relPath: string, limit?: number): HistoryEntry[];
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
}
