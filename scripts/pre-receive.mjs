#!/usr/bin/env node
/**
 * Thin launcher for ad-hoc local runs. The installed bare-repo hook execs
 * dist/git/pre-receive-cli.js (or tsx src/git/pre-receive-cli.ts in development).
 * Policy behavior lives only in src/git/pre-receive-policy.ts.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const distCli = path.join(root, "dist/git/pre-receive-cli.js");
const srcCli = path.join(root, "src/git/pre-receive-cli.ts");
const tsx = path.join(root, "node_modules/.bin/tsx");

let cmd;
let args;
if (fs.existsSync(distCli)) {
  cmd = process.execPath;
  args = [distCli];
} else if (fs.existsSync(tsx) && fs.existsSync(srcCli)) {
  cmd = tsx;
  args = [srcCli];
} else {
  console.error("atelier: build dist/ or install tsx to run pre-receive");
  process.exit(1);
}

const input = fs.readFileSync(0);
const res = spawnSync(cmd, args, {
  input,
  encoding: "utf8",
  env: process.env,
});
if (res.stdout) process.stdout.write(res.stdout);
if (res.stderr) process.stderr.write(res.stderr);
process.exit(res.status ?? 1);
