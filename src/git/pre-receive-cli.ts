/**
 * Sole entry for bare-repo pre-receive. Shares evaluateReceiveBatch with tests.
 * Installed hook: `exec node <absolute-path-to-this-file>`.
 */
import fs from "node:fs";
import path from "node:path";
import { validateAgentTreeDelta, ZERO_SHA } from "./content-policy.js";
import {
  evaluateReceiveBatch,
  parsePreReceiveStdin,
} from "./pre-receive-policy.js";

function gitDir(): string {
  return process.env.GIT_DIR || process.cwd();
}

function gateAllowFilePresent(): boolean {
  try {
    return fs.existsSync(path.join(gitDir(), "atelier-gate.allow"));
  } catch {
    return false;
  }
}

/** Prefer service-written allowlist file; fall back to env for tests. */
function loadUsersAllowlist(): string | undefined {
  const file = path.join(gitDir(), "atelier-users");
  try {
    if (fs.existsSync(file)) {
      return fs
        .readFileSync(file, "utf8")
        .split(/[,\n]/)
        .map((s) => s.trim())
        .filter(Boolean)
        .join(",");
    }
  } catch {
    /* ignore */
  }
  return process.env.ATELIER_USERS;
}

const input = fs.readFileSync(0, "utf8");
const updates = parsePreReceiveStdin(input);
const verdict = evaluateReceiveBatch(updates, {
  ATELIER_ACTOR: process.env.ATELIER_ACTOR,
  ATELIER_USERS: loadUsersAllowlist(),
  gateAllowFile: gateAllowFilePresent(),
});

if (!verdict.ok) {
  process.stderr.write(`${verdict.message}\n`);
  process.exit(1);
}

// Content intake: agent refs may only carry allowlisted markdown paths.
const dir = gitDir();
for (const u of updates) {
  if (!/^refs\/heads\/agent\//.test(u.ref)) continue;
  if (!u.newSha || u.newSha === ZERO_SHA) continue;
  const content = validateAgentTreeDelta(u.oldSha, u.newSha, { gitDir: dir });
  if (!content.ok) {
    process.stderr.write(`${content.message}\n`);
    process.exit(1);
  }
}

process.exit(0);
