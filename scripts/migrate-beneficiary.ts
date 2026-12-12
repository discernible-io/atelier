/**
 * ONE-TIME (re-runnable) rename of frontmatter `user` → `beneficiary` on a
 * live data mount. Dual-read already accepts legacy YAML; this rewrites the
 * store so on-disk matches 1.9.0 writes.
 *
 * Run on host (matches gate uid on files):
 *   podman unshare npx tsx scripts/migrate-beneficiary.ts [--data <dir>] [--dry-run]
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

/** Rename YAML key `user:` → `beneficiary:` only inside the first frontmatter block. */
function rewriteFrontmatterUser(text: string): string {
  if (!text.startsWith("---")) return text;
  const end = text.indexOf("\n---", 3);
  if (end < 0) return text;
  const fm = text.slice(3, end);
  const body = text.slice(end);
  if (!/^user:/m.test(fm)) return text;
  if (/^beneficiary:/m.test(fm)) {
    // Already has beneficiary — drop legacy user line.
    const cleaned = fm.replace(/^user:.*\n?/m, "");
    return `---${cleaned}${body}`;
  }
  const next = fm.replace(/^user:/m, "beneficiary:");
  return `---${next}${body}`;
}

let mdChanged = 0;
for (const dir of DOC_DIRS) {
  const full = path.join(workTree, dir);
  if (!fs.existsSync(full)) continue;
  for (const name of fs.readdirSync(full)) {
    if (!name.endsWith(".md")) continue;
    const file = path.join(full, name);
    const before = fs.readFileSync(file, "utf8");
    const after = rewriteFrontmatterUser(before);
    if (after !== before) {
      mdChanged++;
      if (!dryRun) fs.writeFileSync(file, after, "utf8");
    }
  }
}
console.log(`# markdown files updated: ${mdChanged}`);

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
  "migrate frontmatter user → beneficiary (skill 1.9.0)\n\nActor: atelier";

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
    hookBackup = `${hookPath}.migrate-beneficiary.bak`;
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
