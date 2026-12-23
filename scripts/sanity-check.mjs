#!/usr/bin/env node
/**
 * Sanity check for an atelier data store (canonical bare + gate worktree).
 *
 * Three layers, in order of how they fail in practice:
 *   1. git integrity   — fsck both repos; bare main == HEAD; three-way sync
 *                        (bare main == worktree HEAD == worktree origin/main)
 *   2. worktree drift  — the gate worktree must be a pure projection of
 *                        origin/main: clean status, no untracked files.
 *                        Uncommitted deletions are the feed-blindness
 *                        failure class (a doc 404s while history still has
 *                        it; a checkout later resurrects it silently).
 *   3. content sanity  — every doc parses with the gate's own parser
 *                        (unparseable docs 404 by id and drop out of the
 *                        feed — the W73B incident), ids match filenames,
 *                         ids are unique, events well-formed, Open work
 *                        docs satisfy required fields / anti-zombie.
 *
 * Usage:
 *   npm run sanity                          # default: ./data
 *   npm run sanity -- --data /path/to/data
 *   npm run sanity -- --fix                 # repair git-layer drift (safe
 *                                           # repairs only: tombstone-commit
 *                                           # out-of-band deletions, reset
 *                                           # other worktree drift to
 *                                           # origin/main). Content repairs
 *                                           # (unparseable docs) are never
 *                                           # automatic — they need judgment.
 *
 * Unparseable-doc repair (mechanical, lossless):
 *   npm run sanity -- --repair-docs         # demote non-canonical '## '
 *                                           # headings to '### ' in docs whose
 *                                           # ONLY damage is unexpected
 *                                           # headings (text is preserved —
 *                                           # H3 lines are body text to the
 *                                           # parser); commit + push each
 *                                           # repair as Actor: atelier.
 *                                           # Docs with other damage stay
 *                                           # FAIL for hand-repair.
 *
 * Exit code 0 = sane, 1 = findings. Run while the gate is idle (or accept
 * that a concurrent write may race the drift check).
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parsePiece } from "../src/docs/parse.js";
import {
  assertAntiZombie,
  assertWorkRequiredFields,
} from "../src/policy/rules.js";

const args = process.argv.slice(2);
const fix = args.includes("--fix");
const repairDocs = args.includes("--repair-docs");
const dataFlag = args.includes("--data")
  ? args[args.indexOf("--data") + 1]
  : undefined;
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dataDir = path.resolve(
  dataFlag || process.env.ATELIER_DATA_DIR || path.join(root, "data"),
);
const bareDir = path.join(dataDir, "canonical.git");
const workTree = path.join(dataDir, "worktree");

let findings = 0;
const fail = (msg) => {
  findings++;
  console.log(`FAIL ${msg}`);
};
const info = (msg) => console.log(`  ok  ${msg}`);
const warn = (msg) => console.log(`WARN  ${msg}`);

function git(repo, args_, { allowCommit = false } = {}) {
  const res = spawnSync(
    "git",
    ["-c", `safe.directory=${repo}`, "-C", repo, ...args_],
    {
      encoding: "utf8",
      env: allowCommit
        ? {
            ...process.env,
            GIT_AUTHOR_NAME: "atelier-gate",
            GIT_AUTHOR_EMAIL: "atelier@local",
            GIT_COMMITTER_NAME: "atelier-gate",
            GIT_COMMITTER_EMAIL: "atelier@local",
          }
        : process.env,
    },
  );
  return {
    ok: res.status === 0,
    out: (res.stdout || "").trim(),
    err: (res.stderr || "").trim(),
  };
}

// ---- layout -------------------------------------------------------------
if (!fs.existsSync(path.join(bareDir, "HEAD"))) {
  console.error(`no bare repo at ${bareDir}`);
  process.exit(1);
}
if (!fs.existsSync(path.join(workTree, ".git"))) {
  console.error(`no gate worktree at ${workTree}`);
  process.exit(1);
}
console.log(`# atelier sanity: ${dataDir}\n`);

// ---- 1. git integrity ---------------------------------------------------
for (const [label, repo] of [
  ["bare", bareDir],
  ["worktree", workTree],
]) {
  const fsck = git(repo, ["fsck", "--full"]);
  if (fsck.ok && !fsck.out) info(`${label}: fsck clean`);
  else fail(`${label}: fsck reported problems:\n${fsck.out || fsck.err}`);
}

const bareMain = git(bareDir, ["rev-parse", "--verify", "refs/heads/main"]).out;
const bareHeadRes = git(bareDir, ["rev-parse", "--verify", "HEAD"]);
const bareHead = bareHeadRes.ok ? bareHeadRes.out : "";
if (!bareMain) fail("bare: refs/heads/main missing");
if (!bareHead) {
  fail(
    "bare: HEAD does not resolve (default branch misconfigured; gate expects refs/heads/main)",
  );
} else if (bareMain && bareHead !== bareMain) {
  fail(`bare: main (${bareMain}) != HEAD (${bareHead})`);
}
const bareSymref = git(bareDir, ["symbolic-ref", "HEAD"]).out;
if (bareSymref && bareSymref !== "refs/heads/main") {
  fail(
    `bare: HEAD symref is ${bareSymref}, expect refs/heads/main (fresh clones default to it)`,
  );
}

const wtHead = git(workTree, ["rev-parse", "--verify", "HEAD"]).out;
const wtOrigin = git(workTree, ["rev-parse", "--verify", "origin/main"]).out;
if (wtHead && wtHead === bareMain && wtOrigin === bareMain) {
  info("sync: bare main == worktree HEAD == origin/main");
} else {
  fail(
    `sync mismatch: bare main=${bareMain} worktree HEAD=${wtHead} origin/main=${wtOrigin}`,
  );
}

const agentRefs = git(bareDir, [
  "for-each-ref",
  "--format=%(refname)",
  "refs/heads/agent/",
]).out;
const agentRefCount = agentRefs ? agentRefs.split("\n").length : 0;
if (agentRefCount) {
  warn(
    `leftover refs/heads/agent/*: ${agentRefCount} (proposal workflow retired in 4.1.0)`,
  );
} else {
  info("no leftover refs/heads/agent/*");
}

// ---- 2. worktree drift --------------------------------------------------
const status = git(workTree, ["status", "--porcelain"]).out;
const drift = status ? status.split("\n").filter(Boolean) : [];
if (!drift.length) {
  info("worktree: clean (pure projection of origin/main)");
} else {
  const deleted = [];
  const other = [];
  for (const line of drift) {
    const m = /^\s*D\s+(.+)$/.exec(line);
    if (m && /(^|\/)(work|teams)\/.+\.md$/.test(m[1])) deleted.push(m[1]);
    else other.push(line);
  }
  if (fix) {
    if (deleted.length) {
      // Record out-of-band deletions as tombstone commits so the feed and
      // history carry the teardown (awareness never trails).
      const stage = git(workTree, ["add", "-A", "--", ...deleted]);
      const commit = stage.ok
        ? git(
            workTree,
            [
              "commit",
              "-m",
              `tombstone: record out-of-band deletion of ${deleted.length} doc(s)\n\nActor: atelier`,
            ],
            { allowCommit: true },
          )
        : { ok: false, err: "staging failed" };
      if (commit.ok) {
        // Publish through the bare's pre-receive via the gate allow-file
        // (same mechanism the gate itself uses). Without the push, a later
        // reset to origin/main would resurrect the deleted doc.
        const allow = path.join(bareDir, "atelier-gate.allow");
        fs.writeFileSync(allow, `${Date.now()}\n`, "utf8");
        const push = git(workTree, ["push", "origin", "HEAD:main"]);
        try {
          fs.unlinkSync(allow);
        } catch {
          /* ignore */
        }
        if (push.ok) {
          warn(
            `fixed: committed + pushed tombstone(s) for ${deleted.length} out-of-band deletion(s)`,
          );
        } else {
          fail(`tombstone push failed: ${push.err}`);
        }
      } else {
        fail(`tombstone commit failed: ${commit.err}`);
      }
    }
    // Anything remaining (modified/untracked content) is not an authorized
    // write: the gate is the sole writer and always commits.
    const rest = git(workTree, ["status", "--porcelain"]).out;
    if (rest) {
      const count = rest.split("\n").filter(Boolean).length;
      const reset = git(workTree, ["reset", "--hard", "origin/main"]);
      const clean = git(workTree, ["clean", "-fd"]);
      if (reset.ok && clean.ok) {
        warn(
          `fixed: reset worktree to origin/main (discarded ${count} unauthorized edit(s)/untracked file(s))`,
        );
      } else {
        fail(`worktree reset failed: ${reset.err} ${clean.err}`);
      }
    }
  } else {
    if (deleted.length) {
      fail(
        `worktree drift: ${deleted.length} doc file(s) deleted without a commit (feed-invisible teardown): ${deleted.join(", ")} — rerun with --fix to record tombstones`,
      );
    }
    if (other.length) {
      fail(
        `worktree drift: ${other.length} unauthorized edit(s)/untracked file(s): ${other.join(" | ")} — rerun with --fix to reset to origin/main`,
      );
    }
  }
}

// ---- 3. content sanity (gate's own parser) ------------------------------
const docFiles = [];
const walk = (dir, rel = "") => {
  if (!fs.existsSync(dir)) return;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const r = rel ? `${rel}/${ent.name}` : ent.name;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walk(full, r);
    else if (ent.isFile() && r.endsWith(".md") && r !== "README.md") {
      docFiles.push(r);
    }
  }
};
walk(workTree);
docFiles.sort();

const CANONICAL_H2 = /^## (Summary|Success Criteria|Notes|Links)\s*$/;
const repaired = [];
const ids = new Map();
let brokenCount = 0;
let policyCount = 0;
for (const rel of docFiles) {
  const raw = fs.readFileSync(path.join(workTree, rel), "utf8");
  let fm;
  let body;
  try {
    const doc = parsePiece(rel, raw);
    fm = doc.frontmatter;
    body = doc.body;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    let handled = false;
    if (repairDocs && /Unexpected headings/.test(msg)) {
      // Mechanical, lossless repair: demote non-canonical '## ' headings
      // (after the frontmatter close) to '### ' — text is preserved; H3
      // lines are body text to the parser.
      const lines = raw.split("\n");
      let closes = 0;
      let closeIdx = -1;
      for (let i = 0; i < lines.length; i++) {
        if (/^---\s*$/.test(lines[i])) {
          closes++;
          if (closes === 2) {
            closeIdx = i;
            break;
          }
        }
      }
      if (closeIdx >= 0) {
        const fixedRaw = lines
          .map((line, i) =>
            i > closeIdx && /^##\s+/.test(line) && !CANONICAL_H2.test(line)
              ? line.replace(/^##\s+/, "### ")
              : line,
          )
          .join("\n");
        try {
          const doc = parsePiece(rel, fixedRaw);
          fs.writeFileSync(path.join(workTree, rel), fixedRaw, "utf8");
          fm = doc.frontmatter;
          body = doc.body;
          repaired.push(rel);
          handled = true;
          warn(
            `repaired: demoted stray '##' headings in ${rel} (text preserved, hierarchy flattened)`,
          );
        } catch {
          handled = false; // fall through to FAIL
        }
      }
    }
    if (!handled) {
      brokenCount++;
      fail(
        `unparseable doc: ${rel} — ${msg} (404 by id today; hand-repair, or rerun with --repair-docs when the only damage is stray headings)`,
      );
      continue;
    }
  }
  if (rel.startsWith("work/") || rel.startsWith("teams/")) {
    const base = rel.split("/").pop().replace(/\.md$/, "");
    if (fm.id !== base) {
      fail(`id mismatch: ${rel} has frontmatter id=${fm.id}`);
      brokenCount++;
    }
  }
  if (ids.has(fm.id)) {
    fail(`duplicate doc id ${fm.id}: ${ids.get(fm.id)} + ${rel}`);
    brokenCount++;
  } else {
    ids.set(fm.id, rel);
  }
  for (const ev of fm.events) {
    if (!ev.at || !ev.by || !ev.type) {
      fail(`malformed event in ${rel}: ${JSON.stringify(ev)}`);
      brokenCount++;
    }
  }
  if (fm.kind === "work" && fm.status === "Open") {
    try {
      assertWorkRequiredFields(fm);
      assertAntiZombie(fm);
    } catch (e) {
      policyCount++;
      fail(
        `policy violation in ${rel}: ${
          e instanceof Error ? e.message : String(e)
        }`,
      );
    }
  }
}
if (!brokenCount && !policyCount) {
  info(
    `content: ${ids.size} docs parse clean (ids unique, events well-formed)`,
  );
}
if (!fs.existsSync(path.join(workTree, "meta", "workflow.md"))) {
  fail("meta/workflow.md missing (workflow mirror not seeded)");
} else {
  info("workflow mirror present");
}

// ---- publish doc repairs -------------------------------------------------
if (repaired.length) {
  const add = git(workTree, ["add", "-A", "--", ...repaired]);
  const commit = add.ok
    ? git(
        workTree,
        [
          "commit",
          "-m",
          `repair: demote stray headings in ${repaired.length} unparseable doc(s)\n\nActor: atelier`,
        ],
        { allowCommit: true },
      )
    : { ok: false, err: "staging failed" };
  if (commit.ok) {
    const allow = path.join(bareDir, "atelier-gate.allow");
    fs.writeFileSync(allow, `${Date.now()}\n`, "utf8");
    const push = git(workTree, ["push", "origin", "HEAD:main"]);
    try {
      fs.unlinkSync(allow);
    } catch {
      /* ignore */
    }
    if (push.ok) {
      info(
        `repair: pushed ${repaired.length} repaired doc(s) as Actor: atelier`,
      );
    } else {
      fail(`repair push failed: ${push.err}`);
    }
  } else {
    fail(`repair commit failed: ${commit.err}`);
  }
} else if (!repairDocs) {
  if (brokenCount > 0) {
    console.log(
      "\n# tip: if every broken doc's only damage is stray '##' headings, `--repair-docs` fixes them mechanically",
    );
  }
}

// ---- sidecars -----------------------------------------------------------
for (const sidecar of [
  path.join(dataDir, "watches", "watches.json"),
  path.join(dataDir, "feed-push", "state.json"),
  path.join(dataDir, "idempotency"),
]) {
  if (!fs.existsSync(sidecar)) continue; // optional state
  if (fs.statSync(sidecar).isDirectory()) {
    for (const f of fs.readdirSync(sidecar)) {
      if (!f.endsWith(".json")) continue;
      const p = path.join(sidecar, f);
      try {
        JSON.parse(fs.readFileSync(p, "utf8"));
      } catch {
        fail(`sidecar does not parse: ${p}`);
      }
    }
    continue;
  }
  try {
    JSON.parse(fs.readFileSync(sidecar, "utf8"));
    info(`sidecar ok: ${path.relative(dataDir, sidecar)}`);
  } catch {
    fail(`sidecar does not parse: ${sidecar}`);
  }
}

// ---- summary ------------------------------------------------------------
console.log(
  `\n# files=${docFiles.length} docs=${ids.size} broken=${brokenCount} policy=${policyCount} drift=${drift.length}`,
);
if (findings > 0) {
  console.error(`\nsanity: ${findings} finding(s) above`);
  process.exit(1);
}
console.log("\nsanity: OK");
