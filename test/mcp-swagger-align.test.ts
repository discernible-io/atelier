import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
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
  const listed = swagger.info["x-mcpTools"];
  assert.ok(Array.isArray(listed));
  assert.deepEqual(
    listed?.map((e) => e.name),
    mcpToolNames(),
  );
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
  assert.match(md, /break-glass/i);
});

test("every authenticated workshop path has mcp mapping or http-only", () => {
  const byHttp = catalogByHttp();
  byHttp.set("GET /v1/openapi.json", "openapi");
  byHttp.set("GET /api/skill.md", "skill");
  byHttp.set("GET /v1/docs/{id}/history", "history");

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
