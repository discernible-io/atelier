import assert from "node:assert/strict";
import { test } from "node:test";
import { loadConfig } from "../src/config.js";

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
