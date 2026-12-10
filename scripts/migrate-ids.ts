/**
 * ONE-TIME id migration: every 26-char ULID doc id -> word-word-word
 * (operator decision 2026-12-10; ids must be readable — the mixed-format
 * option was rejected).
 *
 * Rewrites, in ONE atomic commit on the live store:
 * - file renames   work/<ulid>.md -> work/<words>.md (same for teams/)
 * - frontmatter id / team / inspired_by / duplicate_of fields
 * - Links cross-reference lines (id appears in link text AND href)
 * - any other occurrence of each old id string in doc content
 * - watches.json (docs[] / teams[] / mutes[])
 * - wipes the idempotency dir (cached bodies embed old ids)
 *
 * Fixed ids (WORKFLOW, atelier) are NOT ULIDs and stay untouched.
 * Historical commits keep old ids — history is immutable; the full
 * mapping table is embedded in this commit's message.
 *
 * Run (host): podman unshare npx tsx scripts/migrate-ids.ts [--data <dir>]
 * The feed will show one burst of deleted + restored pairs — the one-time
 * cost of the rename, each pair self-explanatory via this commit message.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WORD_ID_RE, isUlid, newDocId } from "../src/ids/words.js";

const args = process.argv.slice(2);
const dataFlag = args.includes("--data")
  ? args[args.indexOf("--data") + 1]
  : undefined;
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dataDir = path.resolve(
  dataFlag || process.env.ATELIER_DATA_DIR || path.join(root, "data"),
);
const workTree = path.join(dataDir, "worktree");

const DOC_DIRS = ["work", "teams"];
const ULID_RE = /^[0-9][0-9A-HJKMNP-TV-Za-z]{25}$/;

// ---- inventory -----------------------------------------------------------
const docFiles: string[] = [];
for (const dir of DOC_DIRS) {
  const full = path.join(workTree, dir);
  if (!fs.existsSync(full)) continue;
  for (const f of fs.readdirSync(full)) {
    if (f.endsWith(".md")) docFiles.push(path.join(dir, f));
  }
}
docFiles.sort();

const ids = new Map<string, string>(); // oldId -> relPath
for (const rel of docFiles) {
  const oldId = path.basename(rel, ".md");
  if (!ULID_RE.test(oldId)) continue;
  ids.set(oldId, rel);
}
console.log(
  `# migrate-ids: ${ids.size} ULID doc(s) of ${docFiles.length} file(s)`,
);

// ---- new ids (unique within the batch) -----------------------------------
const taken = new Set<string>([...ids.keys()]);
const mapping = new Map<string, string>();
for (const oldId of ids.keys()) {
  let fresh = newDocId(taken);
  while (WORD_ID_RE.test(fresh) === false || taken.has(fresh)) {
    fresh = newDocId(taken);
  }
  mapping.set(oldId, fresh);
  taken.add(fresh);
}

// ---- rewrite + rename ----------------------------------------------------
// Longest-id-first replacement guards against any accidental prefix overlap.
const oldIds = [...ids.keys()].sort((a, b) => b.length - a.length);
function rewriteIds(text: string): string {
  let out = text;
  for (const oldId of oldIds) {
    const fresh = mapping.get(oldId);
    if (fresh === undefined) throw new Error(`no mapping for ${oldId}`);
    out = out.split(oldId).join(fresh);
  }
  return out;
}

let moved = 0;
for (const [oldId, rel] of ids) {
  const full = path.join(workTree, rel);
  // DISCIPLINE (wishlist #6): rewrite from FRESH content at write time — an
  // agent patch landing since planning is MIGRATED, never reverted.
  const raw = fs.readFileSync(full, "utf8");
  const rewritten = rewriteIds(raw);
  const fresh = mapping.get(oldId);
  if (fresh === undefined) throw new Error(`no mapping for ${oldId}`);
  const newPath = path.join(
    workTree,
    path.join(path.dirname(rel), `${fresh}.md`),
  );
  fs.writeFileSync(newPath, rewritten, "utf8");
  fs.unlinkSync(full);
  // Late-write guard: a concurrent patch may have re-created the old path
  // after our write — migrate it too (bounded re-checks).
  for (let guard = 0; guard < 3 && fs.existsSync(full); guard++) {
    const lateRaw = fs.readFileSync(full, "utf8");
    fs.writeFileSync(newPath, rewriteIds(lateRaw), "utf8");
    fs.unlinkSync(full);
    console.log(`# late-arriving write migrated: ${rel}`);
  }
  moved++;
}
console.log(`# rewrote + renamed ${moved} doc file(s)`);

// ---- watches sidecar ------------------------------------------------------
const watchesPath = path.join(dataDir, "watches", "watches.json");
if (fs.existsSync(watchesPath)) {
  const before = fs.readFileSync(watchesPath, "utf8");
  const after = rewriteIds(before);
  if (after !== before) {
    fs.writeFileSync(watchesPath, after, "utf8");
    console.log("# watches.json migrated");
  } else {
    console.log("# watches.json had no doc-id references");
  }
}

// ---- idempotency cache: stale bodies embed old ids -----------------------
const idemDir = path.join(dataDir, "idempotency");
if (fs.existsSync(idemDir)) {
  for (const f of fs.readdirSync(idemDir)) fs.unlinkSync(path.join(idemDir, f));
  console.log("# idempotency cache wiped (stale cached bodies)");
}

// ---- verify before commit ------------------------------------------------
let problems = 0;
for (const rel of docFiles) {
  const newRel = rewriteIds(rel);
  const full = path.join(workTree, newRel);
  const raw = fs.readFileSync(full, "utf8");
  const newId = path.basename(newRel, ".md");
  if (!raw.includes(`id: ${newId}`)) {
    console.error(`VERIFY FAIL: ${newRel} missing id: ${newId}`);
    problems++;
  }
  if (ULID_RE.test(newId)) {
    console.error(`VERIFY FAIL: ${newRel} still ULID-shaped`);
    problems++;
  }
  for (const oldId of oldIds) {
    if (raw.includes(oldId)) {
      console.error(`VERIFY FAIL: ${newRel} still references old id ${oldId}`);
      problems++;
    }
  }
}
if (problems) {
  console.error(
    `# ${problems} verification problem(s) — ABORTING (nothing committed; run git checkout . in the worktree to reset)`,
  );
  process.exit(1);
}

// ---- commit + push -------------------------------------------------------
const mappingTable = [...mapping.entries()]
  .map(([o, n]) => `  ${o} -> ${n}`)
  .join("\n");
const message = `id migration: ULID -> word-word-word (${moved} docs; scheme: 3 EFF-short words, ~2.2e9 space)\n\nMapping (old -> new):\n${mappingTable}\n\nActor: atelier`;

process.env.GIT_CONFIG_GLOBAL = "/tmp/gitconfig-san";
fs.writeFileSync("/tmp/gitconfig-san", "[safe]\n\tdirectory = *\n", "utf8");

function git(
  args2: string[],
  env2: Record<string, string> = {},
): { ok: boolean; out: string } {
  const res = spawnSync("git", ["-C", workTree, ...args2], {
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
// Push via origin; when origin points at a container path that does not
// exist here (host-side unshare runs), fall back to the local bare path.
let push = git(["push", "origin", "HEAD:main"]);
if (!push.ok) {
  console.log("# origin push failed — falling back to local bare path");
  push = git(["push", bareDir, "HEAD:main"]);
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
  `# committed + pushed migration (${moved} docs, new tip ${git(["rev-parse", "HEAD"]).out.slice(0, 12)})`,
);
console.log(
  "# the feed will show one burst of deleted + restored pairs — the rename, announced by this commit message",
);
