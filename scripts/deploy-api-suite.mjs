#!/usr/bin/env node
/**
 * Deployment-time API suite (test-constitution outcomes: passed | not-passed).
 *
 * Usage:
 *   ATELIER_URL=http://127.0.0.1:8080 ATELIER_KEY=… node scripts/deploy-api-suite.mjs
 *   ATELIER_URL=https://your.domain:8787 ATELIER_KEY=… node scripts/deploy-api-suite.mjs
 *
 * Exit 0 when every executed case is passed (or skipped for missing credentials).
 * Exit 1 when any case is not-passed.
 */
const base = (process.env.ATELIER_URL || "http://127.0.0.1:8080").replace(
  /\/$/,
  "",
);
const key = process.env.ATELIER_KEY?.trim() || "";
const insecure = process.env.ATELIER_TLS_INSECURE === "true";

/** @type {{ name: string, outcome: "passed" | "not-passed" | "skipped", detail: string }[]} */
const results = [];

function logLine(entry) {
  const line = JSON.stringify({
    component: "deploy-api-suite",
    ...entry,
    timestamp: new Date().toISOString(),
  });
  console.log(line);
}

async function fetchJson(path, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  if (opts.auth && key) headers.authorization = `Bearer ${key}`;
  const res = await fetch(`${base}${path}`, {
    ...opts,
    headers,
    // Node fetch does not take rejectUnauthorized; use ATELIER_TLS_INSECURE only as a marker for curl-like ops.
  });
  const text = await res.text();
  let json;
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = { raw: text };
  }
  return { status: res.status, json, headers: res.headers };
}

async function caseHealth() {
  const name = "GET /health";
  try {
    const { status, json } = await fetchJson("/health");
    if (status === 200 && json.status === "healthy") {
      results.push({
        name,
        outcome: "passed",
        detail: "API returned 200 with status=healthy",
      });
    } else {
      results.push({
        name,
        outcome: "not-passed",
        detail: `expected healthy 200, got ${status} ${JSON.stringify(json)}`,
      });
    }
  } catch (e) {
    results.push({
      name,
      outcome: "not-passed",
      detail: e instanceof Error ? e.message : String(e),
    });
  }
}

async function caseOpenApi() {
  const name = "GET /v1/openapi.json access levels";
  try {
    const { status, json } = await fetchJson("/v1/openapi.json");
    if (status !== 200 || json.openapi !== "3.0.3") {
      results.push({
        name,
        outcome: "not-passed",
        detail: `expected OpenAPI 3.0.3, got ${status}`,
      });
      return;
    }
    const missing = [];
    for (const [p, methods] of Object.entries(json.paths || {})) {
      for (const [method, op] of Object.entries(methods)) {
        if (!op || typeof op !== "object" || !op.operationId) continue;
        if (!op["x-access-level"]) missing.push(`${method.toUpperCase()} ${p}`);
      }
    }
    if (json.components?.securitySchemes?.AtelierPrivilegedRoutes) {
      results.push({
        name,
        outcome: "not-passed",
        detail: "stale AtelierPrivilegedRoutes scheme still present",
      });
      return;
    }
    if (missing.length) {
      results.push({
        name,
        outcome: "not-passed",
        detail: `missing x-access-level: ${missing.slice(0, 5).join(", ")}`,
      });
      return;
    }
    results.push({
      name,
      outcome: "passed",
      detail:
        "OpenAPI served; every operation has x-access-level; no privileged scheme",
    });
  } catch (e) {
    results.push({
      name,
      outcome: "not-passed",
      detail: e instanceof Error ? e.message : String(e),
    });
  }
}

async function caseAuthenticatedTip() {
  const name = "GET /v1/tip authenticated";
  if (!key) {
    results.push({
      name,
      outcome: "skipped",
      detail: "ATELIER_KEY unset; person may enable after secrets are present",
    });
    return;
  }
  try {
    const { status, json } = await fetchJson("/v1/tip", { auth: true });
    if (status === 200 && typeof json.sha === "string") {
      results.push({
        name,
        outcome: "passed",
        detail: "API returned 200 with tip sha",
      });
    } else {
      results.push({
        name,
        outcome: "not-passed",
        detail: `expected tip 200, got ${status} ${JSON.stringify(json)}`,
      });
    }
  } catch (e) {
    results.push({
      name,
      outcome: "not-passed",
      detail: e instanceof Error ? e.message : String(e),
    });
  }
}

await caseHealth();
await caseOpenApi();
await caseAuthenticatedTip();

let failed = 0;
for (const r of results) {
  logLine({
    operation: "deploy.apiSuite",
    test: r.name,
    result:
      r.outcome === "passed"
        ? "success"
        : r.outcome === "skipped"
          ? "success"
          : "failure",
    outcome: r.outcome,
    resultText: r.detail,
    base,
    insecureTlsMarker: insecure,
  });
  if (r.outcome === "not-passed") failed += 1;
}

if (failed > 0) {
  logLine({
    operation: "deploy.apiSuite.summary",
    result: "failure",
    outcome: "not-passed",
    resultText: `${failed} case(s) not-passed`,
    total: results.length,
  });
  process.exit(1);
}

logLine({
  operation: "deploy.apiSuite.summary",
  result: "success",
  outcome: "passed",
  resultText: `all ${results.length} executed cases passed or skipped`,
  total: results.length,
});
process.exit(0);
