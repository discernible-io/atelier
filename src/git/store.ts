import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { GateError } from "../types.js";

export type GitStoreConfig = {
  bareDir: string;
  workTree: string;
  authorName?: string;
  authorEmail?: string;
};

function runGit(
  args: string[],
  opts: { cwd?: string; env?: NodeJS.ProcessEnv },
): string {
  const res = spawnSync("git", args, {
    cwd: opts.cwd,
    env: { ...process.env, ...opts.env },
    encoding: "utf8",
  });
  if (res.status !== 0) {
    const err = (res.stderr || res.stdout || "git failed").trim();
    throw new GateError("cas_conflict", err, 409);
  }
  return (res.stdout || "").trim();
}

export class GitStore {
  constructor(private readonly cfg: GitStoreConfig) {}

  get bareDir() {
    return this.cfg.bareDir;
  }

  initIfNeeded(): void {
    fs.mkdirSync(this.cfg.bareDir, { recursive: true });
    fs.mkdirSync(path.dirname(this.cfg.workTree), { recursive: true });
    if (!fs.existsSync(path.join(this.cfg.bareDir, "HEAD"))) {
      runGit(["init", "--bare", this.cfg.bareDir], {});
    }
    if (!fs.existsSync(path.join(this.cfg.workTree, ".git"))) {
      if (fs.existsSync(this.cfg.workTree)) {
        fs.rmSync(this.cfg.workTree, { recursive: true, force: true });
      }
      runGit(["clone", this.cfg.bareDir, this.cfg.workTree], {});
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

  private safeTip(): string {
    try {
      return runGit(["rev-parse", "HEAD"], { cwd: this.cfg.workTree });
    } catch {
      return "";
    }
  }

  private gitEnv(actor: string): NodeJS.ProcessEnv {
    const name = this.cfg.authorName || "atelier-gate";
    const email = this.cfg.authorEmail || "atelier@local";
    return {
      GIT_AUTHOR_NAME: name,
      GIT_AUTHOR_EMAIL: email,
      GIT_COMMITTER_NAME: name,
      GIT_COMMITTER_EMAIL: email,
      ATELIER_ACTOR: actor,
    };
  }

  tipSha(): string {
    return this.safeTip();
  }

  syncFromBare(): void {
    runGit(["fetch", "origin"], { cwd: this.cfg.workTree });
    const res = spawnSync(
      "git",
      ["rev-parse", "--verify", "origin/main"],
      { cwd: this.cfg.workTree, encoding: "utf8" },
    );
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
    changes: { path: string; content: string | null }[],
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

  private commitAll(message: string, actor: string): string {
    runGit(["add", "-A"], { cwd: this.cfg.workTree });
    const status = runGit(["status", "--porcelain"], {
      cwd: this.cfg.workTree,
    });
    if (!status) return this.tipSha();

    const msg = `${message}\n\nActor: ${actor}`;
    runGit(["commit", "-m", msg], {
      cwd: this.cfg.workTree,
      env: this.gitEnv(actor),
    });
    runGit(["branch", "-M", "main"], { cwd: this.cfg.workTree });
    runGit(["push", "-u", "origin", "HEAD:main"], { cwd: this.cfg.workTree });
    return this.tipSha();
  }
}
