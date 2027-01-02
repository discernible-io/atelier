import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { LIST_QUERY_KEYS } from "../src/docs/query.js";
import { buildAtelierSkillMarkdown } from "../src/http/skill-content.js";
import {
  HTTP_ONLY_OPS,
  MCP_TOOL_CATALOG,
  catalogByHttp,
  mcpToolNames,
} from "../src/mcp/catalog.js";

type SwaggerOp = {
  "x-access-level"?: string;
  "x-mcp-tool"?: string | null;
};

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const swagger = JSON.parse(
  fs.readFileSync(path.join(root, "api-docs/swagger.json"), "utf8"),
) as {
  info: {
    "x-mcpTools"?: { name: string; http: string | null }[];
    "x-httpOnlyOps"?: string[];
  };
  paths: Record<string, Record<string, SwaggerOp>>;
};

test("swagger info.x-mcpTools matches catalog", () => {
  const listed = swagger.info["x-mcpTools"] as
    | { name: string; http: string | null; description: string }[]
    | undefined;
  assert.ok(Array.isArray(listed));
  assert.deepEqual(
    listed?.map((e) => e.name),
    mcpToolNames(),
  );
  for (const entry of MCP_TOOL_CATALOG) {
    const row = listed?.find((e) => e.name === entry.name);
    assert.ok(row, entry.name);
    assert.equal(row?.http, entry.http, `${entry.name} http`);
    assert.equal(
      row?.description,
      entry.description,
      `${entry.name} description`,
    );
  }
  assert.deepEqual(swagger.info["x-httpOnlyOps"], [...HTTP_ONLY_OPS]);
});

test("catalog http ops exist in swagger with matching x-mcp-tool", () => {
  for (const entry of MCP_TOOL_CATALOG) {
    if (!entry.http) continue;
    const [method, ...rest] = entry.http.split(" ");
    const p = rest.join(" ");
    const op = swagger.paths[p]?.[method.toLowerCase()];
    assert.ok(op, `missing swagger path ${entry.http}`);
    assert.equal(op["x-mcp-tool"], entry.name, `${entry.http} x-mcp-tool`);
  }
});

test("http-only ops marked in swagger", () => {
  for (const key of HTTP_ONLY_OPS) {
    const [method, ...rest] = key.split(" ");
    const op = swagger.paths[rest.join(" ")]?.[method.toLowerCase()];
    assert.ok(op, `missing ${key}`);
    assert.equal(op["x-mcp-tool"], null, key);
  }
});

test("skill markdown lists every MCP tool", () => {
  const md = buildAtelierSkillMarkdown();
  for (const name of mcpToolNames()) {
    assert.match(md, new RegExp(`\`${name}\``));
  }
  assert.match(md, /filter\/sort/i);
  assert.match(md, /due_before/);
  assert.match(md, /`list` accepts the same query fields/);
});

test("installable SKILL.md mirror matches generator and swagger x-skill", () => {
  const generated = buildAtelierSkillMarkdown();
  const mirror = fs.readFileSync(
    path.join(root, "atelier-skill/SKILL.md"),
    "utf8",
  );
  assert.equal(
    mirror,
    generated,
    "atelier-skill/SKILL.md drifted from buildAtelierSkillMarkdown(); run npm run sync:skill",
  );
  const skillMeta = swagger.info["x-skill"] as
    | { version?: string; mirror?: string }
    | undefined;
  assert.match(generated, /^version: (\S+)/m);
  const version = /^version: (\S+)/m.exec(generated)?.[1];
  assert.equal(skillMeta?.version, version);
  assert.equal(skillMeta?.mirror, "atelier-skill/SKILL.md");
});

test("README, swagger, catalog, and skill teach the same contract", () => {
  const readme = fs.readFileSync(path.join(root, "README.md"), "utf8");
  const skill = buildAtelierSkillMarkdown();
  const mcpSrc = fs.readFileSync(path.join(root, "src/mcp/server.ts"), "utf8");
  const pieces = swagger.paths["/v1/pieces"]?.get as
    | { parameters?: { name: string }[]; description?: string }
    | undefined;

  assert.match(readme, /unified search/);
  assert.doesNotMatch(readme, /`mine` \(default\)/);
  assert.doesNotMatch(
    readme,
    /`communicate` only from `Closed`\/`Success` → `Closed`\/`Authoritative`/,
  );
  assert.match(readme, /communicate` closes from \*\*Open\*\*/);
  assert.match(readme, /POST \/v1\/teams\/:id\/events\/:type/);
  assert.match(readme, /Succeeded/);
  assert.match(readme, /Communicated/);
  assert.match(skill, /success/);
  assert.match(skill, /Succeeded/);
  assert.match(skill, /Communicated/);
  assert.match(skill, /born `Open`/);

  assert.ok(pieces?.parameters?.some((p) => p.name === "scope"));
  assert.match(pieces?.description ?? "", /unified search/);
  assert.doesNotMatch(
    pieces?.description ?? "",
    /q= case-insensitive Summary substring/,
  );

  const listTool = MCP_TOOL_CATALOG.find((e) => e.name === "list");
  assert.match(listTool?.description ?? "", /unified search/);
  assert.match(listTool?.description ?? "", /scope=exact tag/);
  assert.doesNotMatch(listTool?.description ?? "", /q=Summary substring/);

  assert.match(skill, /scope_set/);
  assert.match(skill, /`scope`/);
  assert.match(skill, /unified search/);
  assert.doesNotMatch(skill, /q=` over summaries/);

  assert.match(readme, /attested: true\\\|false/);
  assert.match(readme, /claimStatement/);
  assert.match(readme, /last_signed/);
  assert.match(readme, /signature\.filesign/);
  assert.match(readme, /stored `filesign` package/);
  assert.match(readme, /filesign\.request/);
  assert.match(readme, /POST \/v1\/teams\/:id\/events\/:type/);
  assert.match(skill, /attested: true\|false/);
  assert.match(skill, /claimStatement/);
  assert.match(skill, /last_signed/);
  assert.match(skill, /signature\.filesign/);
  assert.match(skill, /filesign\.request/);
  assert.match(skill, /`attestations` pages with the same `before`/);

  const historyTool = MCP_TOOL_CATALOG.find((e) => e.name === "history");
  const attestTool = MCP_TOOL_CATALOG.find((e) => e.name === "attestations");
  const readTool = MCP_TOOL_CATALOG.find((e) => e.name === "read");
  const feedTool = MCP_TOOL_CATALOG.find((e) => e.name === "feed");
  assert.match(historyTool?.description ?? "", /claimStatement/);
  assert.match(attestTool?.description ?? "", /before\/next_before/);
  assert.match(readTool?.description ?? "", /last_signed/);
  assert.match(readTool?.description ?? "", /signature\.filesign/);
  assert.match(historyTool?.description ?? "", /filesign/);
  assert.match(attestTool?.description ?? "", /filesign/);
  assert.match(feedTool?.description ?? "", /attested: true\|false/);

  const historyOp = swagger.paths["/v1/pieces/{id}/history"]?.get as
    | { description?: string }
    | undefined;
  const attestOp = swagger.paths["/v1/pieces/{id}/attestations"]?.get as
    | { description?: string; parameters?: { name: string }[] }
    | undefined;
  const readOp = swagger.paths["/v1/pieces/{id}"]?.get as
    | { description?: string }
    | undefined;
  const feedOp = swagger.paths["/v1/feed"]?.get as
    | { description?: string }
    | undefined;
  assert.match(historyOp?.description ?? "", /claimStatement/);
  assert.match(attestOp?.description ?? "", /claimStatement/);
  assert.ok(attestOp?.parameters?.some((p) => p.name === "before"));
  assert.match(readOp?.description ?? "", /last_signed/);
  assert.match(readOp?.description ?? "", /signature\.filesign/);
  assert.match(historyOp?.description ?? "", /filesign/);
  assert.match(attestOp?.description ?? "", /filesign/);
  assert.match(feedOp?.description ?? "", /attested: true\|false/);

  assert.match(readme, /previous mutation or read response `tip`/);
  assert.match(readme, /Do not `GET \/v1\/tip` between your own writes/);
  assert.match(readme, /POST \/v1\/batch/);
  assert.match(skill, /Do \*\*not\*\* `GET \/v1\/tip` between your own writes/);
  assert.match(skill, /POST \/v1\/batch/);
  const tipTool = MCP_TOOL_CATALOG.find((e) => e.name === "tip");
  const batchTool = MCP_TOOL_CATALOG.find((e) => e.name === "batch");
  assert.match(tipTool?.description ?? "", /reuse that response `tip`/);
  assert.match(batchTool?.description ?? "", /known lifecycle/);
  const tipOp = swagger.paths["/v1/tip"]?.get as
    | { description?: string }
    | undefined;
  const batchOp = swagger.paths["/v1/batch"]?.post as
    | { description?: string }
    | undefined;
  assert.match(tipOp?.description ?? "", /reuse that response tip/);
  assert.match(batchOp?.description ?? "", /known lifecycle/);
  assert.doesNotMatch(
    readme,
    /Before any write, get the \*\*latest version\*\*/,
  );

  for (const key of LIST_QUERY_KEYS) {
    assert.match(
      mcpSrc,
      new RegExp(`\\b${key}:`),
      `MCP list schema missing ${key}`,
    );
  }
  for (const field of [
    "before:",
    "if_match:",
    "confirm_wipe:",
    "cursor_invalid",
    "next_before",
  ]) {
    assert.match(mcpSrc, new RegExp(field.replace(":", "\\s*:")), field);
  }
});

test("every authenticated workshop path has mcp mapping or http-only", () => {
  const byHttp = catalogByHttp();
  // 2.9.0 teams-events alias: same tool as the work events route.
  byHttp.set("POST /v1/teams/{id}/events/{type}", "event");

  for (const [p, methods] of Object.entries(swagger.paths)) {
    for (const [method, op] of Object.entries(methods)) {
      if (method.startsWith("x-")) continue;
      const level = op["x-access-level"];
      if (level !== "authenticated" && level !== "privileged") continue;
      const key = `${method.toUpperCase()} ${p}`;
      if ((HTTP_ONLY_OPS as readonly string[]).includes(key)) {
        assert.equal(op["x-mcp-tool"], null);
        continue;
      }
      const tool = byHttp.get(key);
      assert.ok(tool, `no MCP mapping for authenticated ${key}`);
      assert.equal(op["x-mcp-tool"], tool);
    }
  }
});
