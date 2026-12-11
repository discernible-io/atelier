import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { loadConfig, resolveConfigDir } from "../src/config.js";

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

test("development tier does not require base_sha by default", () => {
  const cfg = loadConfig({
    NODE_ENV: "development",
    ATELIER_USERS: "alice",
  });
  assert.equal(cfg.tier, "development");
  assert.equal(cfg.requireBaseSha, false);
});

test("main tier requires base_sha", () => {
  const cfg = loadConfig({
    NODE_ENV: "main",
    ATELIER_USERS: "alice",
    ATELIER_REQUIRE_BASE_SHA: "true",
  });
  assert.equal(cfg.tier, "main");
  assert.equal(cfg.requireBaseSha, true);
});

test("rejects production as NODE_ENV tier", () => {
  assert.throws(
    () => loadConfig({ NODE_ENV: "production" }),
    /not a deployment tier/,
  );
});

test("resolveConfigDir prefers ATELIER_CONFIG_DIR then sibling atelier-app", () => {
  const explicit = path.join(repoRoot, "config", "examples");
  assert.equal(
    resolveConfigDir(
      { NODE_ENV: "development", ATELIER_CONFIG_DIR: explicit },
      "development",
    ),
    explicit,
  );

  const sibling = path.resolve(repoRoot, "../atelier-app/config");
  if (fs.existsSync(path.join(sibling, "development.json"))) {
    assert.equal(
      resolveConfigDir({ NODE_ENV: "development" }, "development"),
      sibling,
    );
  }
});
