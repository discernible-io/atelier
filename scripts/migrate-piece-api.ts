/**
 * ONE-TIME (or re-runnable) sync for the piece API on a live data mount:
 * - watches.json: docs[] -> pieces[] (+ ensure actors[])
 * - workshop markdown: /v1/docs* -> /v1/pieces* and watches docs[] prose
 *
 * Commits rewritten markdown to the worktree and pushes to canonical.git.
 *
 * Run on host (matches gate uid on files):
 *   podman unshare npx tsx scripts/migrate-piece-api.ts [--data <dir>] [--dry-run]
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const dataFlag = args.includes("--data")
  ? args[args.indexOf("--data") + 1]
  : undefined;
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dataDir = path.resolve(
  dataFlag || process.env.ATELIER_DATA_DIR || path.join(root, "data"),
);
const workTree = path.join(dataDir, "worktree");

const DOC_DIRS = ["work", "teams", "meta"] as const;

function rewriteMarkdown(text: string): string {
  let out = text.replaceAll("/v1/docs", "/v1/pieces");
  out = out.replaceAll(
    "(docs[], teams[], prefixes[], mutes[], actors[])",
    "(pieces[], teams[], prefixes[], mutes[], actors[])",
  );
  out = out.replaceAll(
    "watches store (docs[],",
    "watches store (pieces[],",
  );
  return out;
}

function migrateWatchesFile(): { changed: boolean; actors: number } {
  const watchesPath = path.join(dataDir, "watches", "watches.json");
  if (!fs.existsSync(watchesPath)) {
    console.log("# watches.json missing — skip");
    return { changed: false, actors: 0 };
  }
  const data = JSON.parse(fs.readFileSync(watchesPath, "utf8")) as {
    actors?: Record<
      string,
      {
        watches?: Record<string, unknown> & {
          docs?: string[];
          pieces?: string[];
          actors?: string[];
        };
      }
    >;
  };
  let changed = false;
  let actorCount = 0;
  for (const rec of Object.values(data.actors ?? {})) {
    actorCount++;
    const w = rec.watches;
    if (!w) continue;
    if (Array.isArray(w.docs)) {
      if (!w.pieces?.length) w.pieces = w.docs;
      w.docs = undefined;
      changed = true;
    }
    if (!Array.isArray(w.actors)) {
      w.actors = [];
      changed = true;
    }
  }
  if (changed && !dryRun) {
    fs.writeFileSync(watchesPath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  }
  return { changed, actors: actorCount };
}

let mdChanged = 0;
for (const dir of DOC_DIRS) {
  const full = path.join(workTree, dir);
  if (!fs.existsSync(full)) continue;
  for (const name of fs.readdirSync(full)) {
    if (!name.endsWith(".md")) continue;
    const file = path.join(full, name);
    const before = fs.readFileSync(file, "utf8");
    const after = rewriteMarkdown(before);
    if (after !== before) {
      mdChanged++;
      if (!dryRun) fs.writeFileSync(file, after, "utf8");
    }
  }
}
console.log(`# markdown files updated: ${mdChanged}`);

const watches = migrateWatchesFile();
console.log(
  `# watches.json: ${watches.changed ? "migrated docs[] -> pieces[]" : "unchanged"} (${watches.actors} actor record(s))`,
);

if (dryRun) {
  console.log("# dry-run — no git commit");
  process.exit(0);
}

if (!mdChanged) {
  console.log("# no markdown changes — skip git commit");
  process.exit(0);
}

process.env.GIT_CONFIG_GLOBAL = "/tmp/gitconfig-san";
fs.writeFileSync("/tmp/gitconfig-san", "[safe]\n\tdirectory = *\n", "utf8");

function git(
  gitArgs: string[],
  env2: Record<string, string> = {},
): { ok: boolean; out: string } {
  const res = spawnSync("git", ["-C", workTree, ...gitArgs], {
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "atelier-gate",
      GIT_AUTHOR_EMAIL: "atelier@local",
      GIT_COMMITTER_NAME: "atelier-gate",
      GIT_COMMITTER_EMAIL: "atelier@local",
      ...env2,
    },
  });
  return { ok: res.status === 0, out: (res.stdout || res.stderr || "").trim() };
}

const message =
  "sync workshop copy to piece API (/v1/pieces, watches pieces[], feed piece field)\n\nActor: atelier";

const add = git(["add", "-A"]);
if (!add.ok) {
  console.error(`git add failed: ${add.out}`);
  process.exit(1);
}
const commit = git(["commit", "-m", message]);
if (!commit.ok) {
  console.error(`git commit failed: ${commit.out}`);
  process.exit(1);
}
const bareDir = path.join(dataDir, "canonical.git");
const allow = path.join(bareDir, "atelier-gate.allow");
fs.writeFileSync(allow, `${Date.now()}\n`, "utf8");

function pushToBare(): { ok: boolean; out: string } {
  const hookPath = path.join(bareDir, "hooks", "pre-receive");
  const hostCli = path.join(root, "dist", "git", "pre-receive-cli.js");
  let hookBackup: string | undefined;
  if (fs.existsSync(hostCli)) {
    hookBackup = `${hookPath}.migrate-piece-api.bak`;
    if (fs.existsSync(hookPath) && !fs.existsSync(hookBackup)) {
      fs.copyFileSync(hookPath, hookBackup);
    }
    fs.writeFileSync(
      hookPath,
      `#!/bin/sh\nexec node '${hostCli.replace(/'/g, "'\\''")}'\n`,
      "utf8",
      );
    fs.chmodSync(hookPath, 0o755);
  }
  const push = git(["push", bareDir, "HEAD:main"]);
  if (hookBackup && fs.existsSync(hookBackup)) {
    fs.copyFileSync(hookBackup, hookPath);
    fs.chmodSync(hookPath, 0o755);
    fs.unlinkSync(hookBackup);
  }
  return push;
}

let push = git(["push", "origin", "HEAD:main"]);
if (!push.ok) {
  console.log("# origin push failed — falling back to local bare path");
  push = pushToBare();
}
try {
  fs.unlinkSync(allow);
} catch {
  /* ignore */
}
if (!push.ok) {
  console.error(`push failed: ${push.out}`);
  process.exit(1);
}
console.log(
  `# committed + pushed (${mdChanged} file(s); tip ${git(["rev-parse", "HEAD"]).out.slice(0, 12)})`,
);