/**
 * Sole entry for bare-repo pre-receive. Shares evaluateReceiveBatch with tests.
 * Installed hook: `exec node <absolute-path-to-this-file>`.
 */
import fs from "node:fs";
import path from "node:path";
import {
  evaluateReceiveBatch,
  parsePreReceiveStdin,
} from "./pre-receive-policy.js";

function gateAllowFilePresent(): boolean {
  const gitDir = process.env.GIT_DIR || process.cwd();
  try {
    return fs.existsSync(path.join(gitDir, "atelier-gate.allow"));
  } catch {
    return false;
  }
}

const input = fs.readFileSync(0, "utf8");
const updates = parsePreReceiveStdin(input);
const verdict = evaluateReceiveBatch(updates, {
  ATELIER_GATE: process.env.ATELIER_GATE,
  ATELIER_ACTOR: process.env.ATELIER_ACTOR,
  ATELIER_USERS: process.env.ATELIER_USERS,
  gateAllowFile: gateAllowFilePresent(),
});

if (!verdict.ok) {
  process.stderr.write(`${verdict.message}\n`);
  process.exit(1);
}
process.exit(0);
