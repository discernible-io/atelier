#!/usr/bin/env node
/**
 * Sync installable skill mirror from skill-content, and keep swagger
 * info.x-mcpTools / x-skill aligned with src/mcp/catalog.ts.
 *
 * Usage: npx tsx scripts/sync-skill-swagger.mjs
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  SKILL_VERSION,
  buildAtelierSkillMarkdown,
} from "../src/http/skill-content.ts";
import { HTTP_ONLY_OPS, MCP_TOOL_CATALOG } from "../src/mcp/catalog.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const md = buildAtelierSkillMarkdown();
fs.writeFileSync(path.join(root, "atelier-skill/SKILL.md"), md);

const swaggerPath = path.join(root, "api-docs/swagger.json");
const swagger = JSON.parse(fs.readFileSync(swaggerPath, "utf8"));

const catalogTools = MCP_TOOL_CATALOG.map((e) => ({
  name: e.name,
  http: e.http,
  description: e.description,
}));
const catalogHttpOnly = [...HTTP_ONLY_OPS];

const toolsMatch =
  JSON.stringify(swagger.info["x-mcpTools"]) === JSON.stringify(catalogTools);
const httpOnlyMatch =
  JSON.stringify(swagger.info["x-httpOnlyOps"]) ===
  JSON.stringify(catalogHttpOnly);
// N7 discipline: the machine-readable contract version rides with the skill
// version — it must not sit at 0.2.0 while behavior changes.
let infoVersionPatched = false;
if (swagger.info?.version !== SKILL_VERSION) {
  swagger.info.version = SKILL_VERSION;
  infoVersionPatched = true;
}
const skillVersionMatch = swagger.info?.["x-skill"]?.version === SKILL_VERSION;

if (!toolsMatch || !httpOnlyMatch || !skillVersionMatch || infoVersionPatched) {
  // Surgical text updates for version; rewrite x-mcpTools block only when needed.
  let text = fs.readFileSync(swaggerPath, "utf8");
  text = text.replace(
    /("x-skill"\s*:\s*\{[\s\S]*?"version"\s*:\s*")[^"]+(")/,
    `$1${SKILL_VERSION}$2`,
  );
  // N7: the contract version rides with the skill version (surgical too).
  text = text.replace(
    /("info"\s*:\s*\{[\s\S]*?"version"\s*:\s*")[^"]+(")/,
    `$1${SKILL_VERSION}$2`,
  );
  if (!toolsMatch || !httpOnlyMatch) {
    swagger.info["x-mcpTools"] = catalogTools;
    swagger.info["x-httpOnlyOps"] = catalogHttpOnly;
    const prevSkill = swagger.info["x-skill"] || {};
    swagger.info["x-skill"] = {
      path: "/skill.md",
      version: SKILL_VERSION,
      changelog: prevSkill.changelog || "/v1/skill/changelog",
      mirror: "atelier-skill/SKILL.md",
    };
    text = `${JSON.stringify(swagger, null, 2)}\n`;
    console.warn(
      "swagger x-mcpTools/x-httpOnlyOps differed from catalog; rewrote swagger.json (formatting may change)",
    );
  }
  fs.writeFileSync(swaggerPath, text);
  // JSON.stringify expands compact arrays; biome check requires the repo layout.
  const formatted = spawnSync(
    "npx",
    ["biome", "check", "--write", swaggerPath],
    { cwd: root, encoding: "utf8" },
  );
  if (formatted.status !== 0) {
    throw new Error(
      `biome format of swagger.json failed: ${formatted.stderr || formatted.stdout}`,
    );
  }
}

console.log(
  `synced atelier-skill/SKILL.md @ ${SKILL_VERSION}; swagger x-mcpTools ${toolsMatch ? "ok" : "updated"}; x-skill ${skillVersionMatch ? "ok" : "updated"}`,
);
