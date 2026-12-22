import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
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

test("rodit enabled requires NEAR RPC budgets", () => {
  // Isolate from sibling atelier-app tier JSON (which may already carry budgets).
  const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), "atelier-cfg-"));
  try {
    fs.writeFileSync(path.join(emptyDir, "development.json"), "{}\n");
    fs.writeFileSync(
      path.join(emptyDir, "custom-environment-variables.json"),
      "{}\n",
    );
    assert.throws(
      () =>
        loadConfig({
          NODE_ENV: "development",
          ATELIER_CONFIG_DIR: emptyDir,
          ATELIER_USERS: "alice",
          ATELIER_RODIT_AUTH_ENABLED: "true",
          NEAR_RPC_URL: "https://rpc.example",
        }),
      /NEAR_RPC_BUDGET/,
    );
    const cfg = loadConfig({
      NODE_ENV: "development",
      ATELIER_CONFIG_DIR: emptyDir,
      ATELIER_USERS: "alice",
      ATELIER_RODIT_AUTH_ENABLED: "true",
      NEAR_RPC_URL: "https://rpc.example",
      NEAR_RPC_BUDGET_MONTHLY: "1000",
      NEAR_RPC_BUDGET_USER_DAY: "100",
      NEAR_RPC_BUDGET_USER_SESSION: "10",
    });
    assert.equal(cfg.near.budgetMonthly, 1000);
    assert.equal(cfg.near.rpcTimeoutMs, 10_000);
    assert.equal(cfg.near.rpcCacheTtlMs, 30_000);
    assert.equal(cfg.near.sessionValidationCacheTtlMs, 60_000);
  } finally {
    fs.rmSync(emptyDir, { recursive: true, force: true });
  }
});

test("rejects JSON boolean for truthy config keys", () => {
  assert.throws(
    () =>
      loadConfig({
        NODE_ENV: "development",
        ATELIER_USERS: "alice",
        ATELIER_RODIT_AUTH_ENABLED: true as unknown as string,
      }),
    /string "true" or "false"/,
  );
});

test("cache TTLs load from examples and env map", () => {
  const examples = path.join(repoRoot, "config", "examples");
  const fromFile = loadConfig({
    NODE_ENV: "development",
    ATELIER_CONFIG_DIR: examples,
    ATELIER_USERS: "alice",
  });
  assert.equal(fromFile.near.rpcCacheTtlMs, 30_000);
  assert.equal(fromFile.near.sessionValidationCacheTtlMs, 60_000);

  const fromEnv = loadConfig({
    NODE_ENV: "development",
    ATELIER_CONFIG_DIR: examples,
    ATELIER_USERS: "alice",
    NEAR_RPC_CACHE_TTL: "15000",
    SESSION_VALIDATION_CACHE_TTL: "45000",
  });
  assert.equal(fromEnv.near.rpcCacheTtlMs, 15_000);
  assert.equal(fromEnv.near.sessionValidationCacheTtlMs, 45_000);
});

test("deploy.yml cache TTLs match example tier JSON and env map", () => {
  const yml = fs.readFileSync(
    path.join(repoRoot, ".github", "workflows", "deploy.yml"),
    "utf8",
  );
  const envMap = JSON.parse(
    fs.readFileSync(
      path.join(repoRoot, "config", "custom-environment-variables.json"),
      "utf8",
    ),
  ) as Record<string, unknown>;
  for (const key of ["NEAR_RPC_CACHE_TTL", "SESSION_VALIDATION_CACHE_TTL"]) {
    assert.equal(envMap[key], key);
    const match = yml.match(new RegExp(`^  ${key}:\\s*"(\\d+)"\\s*$`, "m"));
    assert.ok(match, `deploy.yml env must set ${key}`);
    for (const tier of ["development", "main"]) {
      const tierJson = JSON.parse(
        fs.readFileSync(
          path.join(repoRoot, "config", "examples", `${tier}.json`),
          "utf8",
        ),
      ) as Record<string, unknown>;
      assert.equal(String(tierJson[key]), match[1]);
    }
  }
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
