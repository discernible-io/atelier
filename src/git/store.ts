import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { GateError } from "../types.js";
import type { FileChange, HistoryEntry, RepoStore } from "./types.js";

export type GitStoreConfig = {
  bareDir: string;
  workTree: string;
  authorName?: string;
  authorEmail?: string;
  /** Optional origin URL override (forge backends). */
  remoteUrl?: string;
};

function runGit(
  args: string[],
  opts: { cwd?: string; env?: NodeJS.ProcessEnv; input?: string },
): string {
  const res = spawnSync("git", args, {
    cwd: opts.cwd,
    env: { ...process.env, ...opts.env },
    encoding: "utf8",
    input: opts.input,
  });
  if (res.status !== 0) {
    const err = (res.stderr || res.stdout || "git failed").trim();
    throw new GateError("cas_conflict", err, 409);
  }
  return (res.stdout || "").trim();
}

export class GitStore implements RepoStore {
  constructor(private readonly cfg: GitStoreConfig) {}

  get bareDir() {
    return this.cfg.bareDir;
  }

  get workTree() {
    return this.cfg.workTree;
  }

  initIfNeeded(): void {
    fs.mkdirSync(this.cfg.bareDir, { recursive: true });
    fs.mkdirSync(path.dirname(this.cfg.workTree), { recursive: true });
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

  private gitEnv(actor: string, gate = false): NodeJS.ProcessEnv {
    const name = this.cfg.authorName || "atelier-gate";
    const email = this.cfg.authorEmail || "atelier@local";
    return {
      GIT_AUTHOR_NAME: name,
      GIT_AUTHOR_EMAIL: email,
      GIT_COMMITTER_NAME: name,
      GIT_COMMITTER_EMAIL: email,
      ATELIER_ACTOR: actor,
      ...(gate ? { ATELIER_GATE: "1" } : {}),
    };
  }

  tipSha(): string {
    return this.safeTip();
  }

  syncFromBare(): void {
    runGit(["fetch", "origin"], { cwd: this.cfg.workTree });
    const res = spawnSync("git", ["rev-parse", "--verify", "origin/main"], {
      cwd: this.cfg.workTree,
      encoding: "utf8",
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
      { cwd: this.cfg.workTree, encoding: "utf8" },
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
  ): string {
    this.syncFromBare();
    const tip = this.tipSha();
    if (baseSha && tip && baseSha !== tip) {
      throw new GateError(
        "cas_conflict",
        `base_sha ${baseSha} != tip ${tip}`,
        409,
      );
    }

    for (const ch of changes) {
      if (!ch.path.endsWith(".md")) {
        throw new GateError("invalid_document", "only .md paths allowed");
      }
      const full = path.join(this.cfg.workTree, ch.path);
      if (ch.content === null) {
        if (fs.existsSync(full)) fs.unlinkSync(full);
      } else {
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, ch.content, "utf8");
      }
    }

    return this.commitAll(message, actor);
  }

  pathHistory(relPath: string, limit = 20): HistoryEntry[] {
    const n = Math.max(1, Math.min(limit, 100));
    const format = "%H%x09%cI%x09%s";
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
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [sha, at, ...rest] = line.split("\t");
        const message = rest.join("\t");
        const actorMatch = /Actor:\s*(\S+)/.exec(message);
        return {
          sha,
          at,
          message,
          ...(actorMatch ? { actor: actorMatch[1] } : {}),
        };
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
    if (!normalized.startsWith("refs/heads/agent/")) {
      throw new GateError(
        "forbidden",
        "only refs/heads/agent/<actor>/* may be promoted",
        403,
      );
    }
    this.syncFromBare();
    const tip = this.tipSha();
    if (baseSha && tip && baseSha !== tip) {
      throw new GateError(
        "cas_conflict",
        `base_sha ${baseSha} != tip ${tip}`,
        409,
      );
    }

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

    runGit(
      ["merge", "--no-ff", "-m", `${message}\n\nActor: ${actor}`, proposalSha],
      {
        cwd: this.cfg.workTree,
        env: this.gitEnv(actor, true),
      },
    );
    runGit(["branch", "-M", "main"], { cwd: this.cfg.workTree });
    this.pushMain(actor);
    return this.tipSha();
  }

  private withGateAllow<T>(fn: () => T): T {
    const allow = path.join(this.cfg.bareDir, "atelier-gate.allow");
    fs.writeFileSync(allow, `${Date.now()}\n`, "utf8");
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
    this.withGateAllow(() => {
      runGit(["push", "-u", "origin", "HEAD:main"], {
        cwd: this.cfg.workTree,
        env: this.gitEnv(actor, true),
      });
    });
  }

  private commitAll(message: string, actor: string): string {
    runGit(["add", "-A"], { cwd: this.cfg.workTree });
    const status = runGit(["status", "--porcelain"], {
      cwd: this.cfg.workTree,
    });
    if (!status) return this.tipSha();

    const msg = `${message}\n\nActor: ${actor}`;
    runGit(["commit", "-m", msg], {
      cwd: this.cfg.workTree,
      env: this.gitEnv(actor, true),
    });
    runGit(["branch", "-M", "main"], { cwd: this.cfg.workTree });
    this.pushMain(actor);
    return this.tipSha();
  }
}

export function createLocalStore(cfg: GitStoreConfig): GitStore {
  return new GitStore(cfg);
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}
