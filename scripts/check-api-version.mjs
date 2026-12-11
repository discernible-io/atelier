#!/usr/bin/env node
/**
 * N7 (wishlist): behavior changes MUST bump the API version in the same
 * commit — CI-enforceable. If the last commit touched a behavior-carrying
 * surface (HTTP app, swagger, skill contract) without bumping SKILL_VERSION,
 * fail with a teaching message.
 */
import { execSync } from "node:child_process";
import fs from "node:fs";

const SURFACES = [
  "src/http/app.ts",
  "src/http/skill-content.ts",
  "src/mcp/catalog.ts",
  "src/mcp/server.ts",
  "api-docs/swagger.json",
  "src/policy/rules.ts",
];
const VERSION_FILE = "src/http/skill-content.ts";

function sh(cmd) {
  try {
    return execSync(cmd, { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] });
  } catch {
    return "";
  }
}

const mergeBase = sh("git rev-parse HEAD~1 2>/dev/null").trim();
if (!mergeBase) {
  console.log("check:api-version: no parent commit (fresh repo) — ok");
  process.exit(0);
}

const changed = sh(`git diff --name-only ${mergeBase} HEAD`)
  .split("\n")
  .filter(Boolean);
if (
  !changed.some((f) =>
    SURFACES.some((s) => f === s || f.startsWith("src/http/")),
  )
) {
  console.log("check:api-version: no behavior-carrying surface changed — ok");
  process.exit(0);
}

const now = fs.readFileSync(VERSION_FILE, "utf8");
const before = execSync(`git show ${mergeBase}:${VERSION_FILE}`, {
  encoding: "utf8",
});
const ver = (s) => /SKILL_VERSION = "([^"]+)"/.exec(s)?.[1];
const after = ver(now);
const prev = ver(before);

if (!after || !prev) {
  console.error(
    "check:api-version: SKILL_VERSION not found in skill-content.ts",
  );
  process.exit(1);
}
if (after === prev) {
  console.error(
    `check:api-version: this commit changes the API surface (${changed.filter((f) => SURFACES.includes(f)).join(", ")}) but SKILL_VERSION stayed ${after}. Bump SKILL_VERSION and add a SKILL_RELEASE_DELTAS entry in the SAME commit (N7: changelog integrity).`,
  );
  process.exit(1);
}
console.log(`check:api-version: ${prev} -> ${after} — ok`);
