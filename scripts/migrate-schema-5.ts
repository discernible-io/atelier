/**
 * Rewrite a live atelier data mount to the 5.0.0 stored schema.
 *
 *   npx tsx scripts/migrate-schema-5.ts --data <dir>           # dry-run
 *   npx tsx scripts/migrate-schema-5.ts --data <dir> --yes
 *
 * Prefer the wrapper: ./scripts/migrate-schema-5.sh
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parsePiece } from "../src/docs/parse.js";
import {
  legacySchema5Tokens,
  rewritePieceSchema5,
} from "../src/docs/schema5-migrate.js";

const args = process.argv.slice(2);
const apply = args.includes("--yes");
const dataFlag = args.includes("--data")
  ? args[args.indexOf("--data") + 1]
  : undefined;
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dataDir = path.resolve(
  dataFlag ||
    process.env.ATELIER_DATA_DIR ||
    path.join(root, "../atelier-app/data"),
);
const workTree = path.join(dataDir, "worktree");
const bareDir = path.join(dataDir, "canonical.git");
const DOC_DIRS = ["work", "teams", "meta"] as const;

function git(
  cwd: string,
  gitArgs: string[],
  env2: Record<string, string> = {},
): { ok: boolean; out: string } {
  const res = spawnSync(
    "git",
    ["-c", "safe.directory=*", "-C", cwd, ...gitArgs],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "atelier-gate",
        GIT_AUTHOR_EMAIL: "atelier@local",
        GIT_COMMITTER_NAME: "atelier-gate",
        GIT_COMMITTER_EMAIL: "atelier@local",
        ...env2,
      },
    },
  );
  return { ok: res.status === 0, out: (res.stdout || res.stderr || "").trim() };
}

if (!fs.existsSync(workTree) || !fs.existsSync(bareDir)) {
  console.error(`missing worktree or canonical.git under ${dataDir}`);
  process.exit(1);
}

type PlanRow = {
  rel: string;
  closeReason: boolean;
  events: number;
  workflowMirror: boolean;
};

const plan: PlanRow[] = [];
const writes: { file: string; text: string }[] = [];

for (const dir of DOC_DIRS) {
  const full = path.join(workTree, dir);
  if (!fs.existsSync(full)) continue;
  for (const name of fs.readdirSync(full).sort()) {
    if (!name.endsWith(".md")) continue;
    const file = path.join(full, name);
    const before = fs.readFileSync(file, "utf8");
    const rewritten = rewritePieceSchema5(before);
    if (!rewritten.changed) continue;
    plan.push({
      rel: `${dir}/${name}`,
      closeReason: rewritten.closeReason,
      events: rewritten.events,
      workflowMirror: rewritten.workflowMirror,
    });
    writes.push({ file, text: rewritten.text });
  }
}

const closeReasonFiles = plan.filter((r) => r.closeReason).length;
const eventRewrites = plan.reduce((n, r) => n + r.events, 0);
const workflowFiles = plan.filter((r) => r.workflowMirror).length;

console.log(`==> data:              ${dataDir}`);
console.log(`==> files to rewrite:  ${plan.length}`);
console.log(`==> close_reason:      ${closeReasonFiles}`);
console.log(`==> complete events:   ${eventRewrites}`);
console.log(`==> WORKFLOW mirror:   ${workflowFiles}`);
for (const row of plan.slice(0, 12)) {
  const bits = [
    row.closeReason ? "close_reason" : null,
    row.events ? `${row.events} event(s)` : null,
    row.workflowMirror ? "workflow-mirror" : null,
  ].filter(Boolean);
  console.log(`    ${row.rel} (${bits.join(", ")})`);
}
if (plan.length > 12) console.log(`    … ${plan.length - 12} more`);

if (!apply) {
  console.log("[dry-run] nothing written. Re-run with --yes to apply.");
  process.exit(0);
}

if (!plan.length) {
  console.log("store already matches schema 5.0.0 — no commit");
  process.exit(0);
}

for (const w of writes) {
  fs.writeFileSync(w.file, w.text, "utf8");
}

const leftovers: string[] = [];
const unparsable: string[] = [];
for (const dir of DOC_DIRS) {
  const full = path.join(workTree, dir);
  if (!fs.existsSync(full)) continue;
  for (const name of fs.readdirSync(full)) {
    if (!name.endsWith(".md")) continue;
    const rel = `${dir}/${name}`;
    const raw = fs.readFileSync(path.join(full, name), "utf8");
    const legacy = legacySchema5Tokens(raw);
    if (legacy.length) leftovers.push(`${rel}: ${legacy.join(",")}`);
    try {
      parsePiece(rel, raw);
    } catch (e) {
      unparsable.push(`${rel}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}
if (leftovers.length || unparsable.length) {
  console.error("rewrite verification failed");
  for (const line of leftovers) console.error(`  leftover ${line}`);
  for (const line of unparsable) console.error(`  parse ${line}`);
  process.exit(1);
}

const add = git(workTree, ["add", "-A"]);
if (!add.ok) {
  console.error(`git add failed: ${add.out}`);
  process.exit(1);
}
const message =
  "migrate stored schema to 5.0.0 (success/Succeeded/Communicated)\n\nActor: atelier";
const commit = git(workTree, ["commit", "-m", message]);
if (!commit.ok) {
  console.error(`git commit failed: ${commit.out}`);
  process.exit(1);
}
git(workTree, ["branch", "-M", "main"]);

const token = randomBytes(32).toString("hex");
const allow = path.join(bareDir, "atelier-gate.allow");
const hookPath = path.join(bareDir, "hooks", "pre-receive");
const hostCli = path.join(root, "dist", "git", "pre-receive-cli.js");
if (!fs.existsSync(hostCli)) {
  console.error(`missing ${hostCli} — run npm run build before --yes`);
  process.exit(1);
}
const hadHook = fs.existsSync(hookPath);
const hookBackup = `${hookPath}.migrate-schema-5.bak`;
if (hadHook) {
  fs.copyFileSync(hookPath, hookBackup);
}
fs.mkdirSync(path.dirname(hookPath), { recursive: true });
fs.writeFileSync(
  hookPath,
  `#!/bin/sh\nexec node '${hostCli.replace(/'/g, "'\\''")}'\n`,
  "utf8",
);
fs.chmodSync(hookPath, 0o755);
fs.writeFileSync(allow, `${token}\n`, "utf8");

let push: { ok: boolean; out: string };
try {
  push = git(workTree, ["push", bareDir, "HEAD:main"], {
    ATELIER_GATE_PUSH_TOKEN: token,
  });
} finally {
  try {
    fs.unlinkSync(allow);
  } catch {
    /* ignore */
  }
  if (hadHook && fs.existsSync(hookBackup)) {
    fs.copyFileSync(hookBackup, hookPath);
    fs.chmodSync(hookPath, 0o755);
    fs.unlinkSync(hookBackup);
  } else if (!hadHook && fs.existsSync(hookPath)) {
    // Mirror clones do not copy hooks. Leave the bare repo without a
    // host-path hook; the 5.0.0 gate reinstalls the container path on boot.
    fs.unlinkSync(hookPath);
  }
}

if (!push.ok) {
  console.error(`push failed: ${push.out}`);
  process.exit(1);
}

const tip = git(bareDir, ["rev-parse", "HEAD"]);
console.log(
  `committed + pushed ${plan.length} file(s); tip ${tip.out.slice(0, 12)}`,
);
