import { spawnSync } from "node:child_process";
import type { AtelierConfig } from "../config.js";
import { GateError } from "../types.js";
import { GitStore, type GitStoreConfig } from "./store.js";
import type { RepoStore } from "./types.js";

/**
 * Forge backends use the same local bare+worktree writer; origin points at
 * GitHub/GitLab. The gate remains the sole writer to protected `main`.
 * Users/agents fetch-only from the forge; proposal refs land under
 * refs/heads/agent/<actor>/*.
 */
export function createRepoStore(cfg: AtelierConfig): RepoStore {
  const base: GitStoreConfig = {
    bareDir: cfg.bareDir,
    workTree: cfg.workTree,
  };

  if (cfg.gitBackend === "local") {
    return new GitStore(base);
  }

  if (cfg.gitBackend === "github") {
    const remote =
      cfg.github.remoteUrl ||
      (cfg.github.repo
        ? authenticatedGithubUrl(cfg.github.repo, cfg.github.token)
        : undefined);
    if (!remote) {
      throw new Error(
        "ATELIER_GIT_BACKEND=github requires ATELIER_GITHUB_REPO or ATELIER_GITHUB_REMOTE",
      );
    }
    return new GitStore({ ...base, remoteUrl: remote });
  }

  if (cfg.gitBackend === "gitlab") {
    const remote =
      cfg.gitlab.remoteUrl ||
      (cfg.gitlab.project
        ? authenticatedGitlabUrl(
            cfg.gitlab.host,
            cfg.gitlab.project,
            cfg.gitlab.token,
          )
        : undefined);
    if (!remote) {
      throw new Error(
        "ATELIER_GIT_BACKEND=gitlab requires ATELIER_GITLAB_PROJECT or ATELIER_GITLAB_REMOTE",
      );
    }
    return new GitStore({ ...base, remoteUrl: remote });
  }

  throw new Error(`unknown git backend ${(cfg as AtelierConfig).gitBackend}`);
}

function authenticatedGithubUrl(repo: string, token?: string): string {
  if (!token) return `https://github.com/${repo}.git`;
  return `https://x-access-token:${token}@github.com/${repo}.git`;
}

function authenticatedGitlabUrl(
  host: string,
  project: string,
  token?: string,
): string {
  const base = host.replace(/\/$/, "");
  const encoded = project.split("/").map(encodeURIComponent).join("/");
  if (!token) return `${base}/${encoded}.git`;
  // GitLab HTTPS with personal/project access token
  const u = new URL(base);
  return `https://oauth2:${token}@${u.host}/${encoded}.git`;
}

/** Verify forge connectivity (fetch) — soft check used at boot. */
export function probeForgeRemote(store: RepoStore): void {
  if (!(store instanceof GitStore)) return;
  const res = spawnSync("git", ["ls-remote", "--heads", "origin"], {
    cwd: store.workTree,
    encoding: "utf8",
  });
  if (res.status !== 0) {
    throw new GateError(
      "cas_conflict",
      `forge remote probe failed: ${(res.stderr || res.stdout || "").trim()}`,
      503,
    );
  }
}
