#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dataDir =
  process.env.ATELIER_DATA_DIR ||
  fs.mkdtempSync(path.join(os.tmpdir(), "atelier-drift-"));

const res = spawnSync("npx", ["tsx", "scripts/check-workflow-drift.ts"], {
  cwd: root,
  env: {
    ...process.env,
    NODE_ENV: process.env.NODE_ENV || "development",
    ATELIER_DATA_DIR: dataDir,
    ATELIER_USERS: process.env.ATELIER_USERS || "ci",
    ATELIER_API_KEYS: process.env.ATELIER_API_KEYS || "ci=ci-key",
    ATELIER_REQUIRE_BASE_SHA: "false",
  },
  encoding: "utf8",
});
process.stdout.write(res.stdout || "");
process.stderr.write(res.stderr || "");
process.exit(res.status ?? 1);
