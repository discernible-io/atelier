import assert from "node:assert/strict";
import fs from "node:fs";
import type { Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { authConfigFromParts } from "../src/auth/users.js";
import { GitStore } from "../src/git/store.js";
import { createApp } from "../src/http/app.js";
import { AtelierService } from "../src/service.js";

let tmp: string;
let service: AtelierService;
let server: Server;
let base: string;
const key = "alice-dev-key";

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "atelier-it-"));
  const bareDir = path.join(tmp, "canonical.git");
  const workTree = path.join(tmp, "worktree");
  const idempotencyDir = path.join(tmp, "idempotency");
  const store = new GitStore({ bareDir, workTree });
  store.initIfNeeded();
  const cli = path.resolve("src/git/pre-receive-cli.ts");
  const tsx = path.resolve("node_modules/.bin/tsx");
  if (fs.existsSync(cli) && fs.existsSync(tsx)) {
    store.installPreReceiveHook(cli, tsx);
  }

  const auth = authConfigFromParts({
    users: ["alice", "bob"],
    apiKeysRaw: `alice=${key},bob=bob-dev-key`,
    breakglassKey: "ops-secret",
  });
  service = new AtelierService(store, {
    requireBaseSha: true,
    auth,
    idempotencyDir,
  });
  service.ensureWorkflowMirror("atelier", "");

  const app = createApp(service, auth);
  await new Promise<void>((resolve) => {
    server = app.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("no addr");
  base = `http://127.0.0.1:${addr.port}`;
});

after(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
  fs.rmSync(tmp, { recursive: true, force: true });
});

async function api(
  method: string,
  p: string,
  body?: unknown,
  headers: Record<string, string> = {},
) {
  const res = await fetch(`${base}${p}`, {
    method,
    headers: {
      authorization: `Bearer ${key}`,
      "content-type": "application/json",
      ...headers,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json };
}

test("CAS required and error envelope", async () => {
  const tip = await api("GET", "/v1/tip");
  const missing = await api("POST", "/v1/teams", {
    name: "t",
    user: "alice",
    summary: "s",
    success_criteria: "sc",
    base_sha: "",
  });
  assert.equal(missing.status, 400);
  assert.equal(missing.json.error.code, "CAS_REQUIRED");
  assert.ok(missing.json.requestId);
  assert.ok(missing.json.timestamp);

  const team = await api("POST", "/v1/teams", {
    name: "platform",
    user: "alice",
    summary: "Platform",
    success_criteria: "ok",
    base_sha: tip.json.sha,
  });
  assert.equal(team.status, 201);

  const badTeam = await api("POST", "/v1/work", {
    user: "alice",
    team: "does-not-exist",
    summary: "x",
    success_criteria: "y",
    base_sha: team.json.tip,
  });
  assert.equal(badTeam.status, 400);
  assert.equal(badTeam.json.error.code, "UNKNOWN_TEAM");

  const work = await api(
    "POST",
    "/v1/work",
    {
      user: "alice",
      team: team.json.doc.id,
      summary: "First",
      success_criteria: "done",
      base_sha: team.json.tip,
    },
    { "Idempotency-Key": "work-1" },
  );
  assert.equal(work.status, 201);

  const again = await api(
    "POST",
    "/v1/work",
    {
      user: "alice",
      team: team.json.doc.id,
      summary: "First",
      success_criteria: "done",
      base_sha: team.json.tip,
    },
    { "Idempotency-Key": "work-1" },
  );
  assert.equal(again.status, 201);
  assert.equal(again.json.doc.id, work.json.doc.id);

  const unknownUser = await api("POST", "/v1/work", {
    user: "eve",
    team: team.json.doc.id,
    summary: "bad",
    success_criteria: "x",
    base_sha: work.json.tip,
  });
  assert.equal(unknownUser.status, 400);
  assert.equal(unknownUser.json.error.code, "UNKNOWN_ACTOR");

  const claimed = await api("POST", `/v1/work/${work.json.doc.id}/claim`, {
    due_date: "2000-01-01",
    base_sha: work.json.tip,
  });
  assert.equal(claimed.status, 200);
  assert.ok(claimed.json.warnings.includes("overdue_active"));

  const got = await api("GET", `/v1/docs/${work.json.doc.id}`);
  assert.ok(got.json.warnings.includes("overdue_active"));

  const hist = await api("GET", `/v1/docs/${work.json.doc.id}/history`);
  assert.ok(hist.json.events.length >= 1);
  assert.ok(Array.isArray(hist.json.commits));

  const done = await api(
    "POST",
    `/v1/work/${work.json.doc.id}/events/complete`,
    { base_sha: claimed.json.tip },
  );
  assert.equal(done.json.doc.status, "Closed");
});

test("health and openapi", async () => {
  const h = await fetch(`${base}/health`);
  assert.equal(h.status, 200);
  const health = await h.json();
  assert.equal(health.status, "healthy");
  assert.ok(health.timestamp);
  assert.equal(health.tip, undefined);

  const o = await fetch(`${base}/v1/openapi.json`);
  assert.equal(o.status, 200);
  const spec = await o.json();
  assert.equal(spec.openapi, "3.0.3");
  assert.equal(spec.paths["/health"].get["x-access-level"], "public");
  assert.equal(spec.paths["/v1/tip"].get["x-access-level"], "authenticated");

  const s = await fetch(`${base}/api-docs/swagger.json`);
  assert.equal(s.status, 200);
  const swagger = await s.json();
  assert.equal(swagger.info.title, "atelier");
  assert.deepEqual(swagger.paths["/health"], spec.paths["/health"]);

  const skill = await fetch(`${base}/skill.md`);
  assert.equal(skill.status, 200);
  assert.match(skill.headers.get("content-type") || "", /markdown/);
  const md = await skill.text();
  assert.match(md, /^---\nname: atelier/m);
  assert.match(md, /federated peer/i);
  assert.match(md, /identyclaw_ensure_session/);
  assert.match(md, /identyclaw_request/);
  assert.match(md, /does \*\*not\*\* inherit the home IdentyClaw/i);

  const skillAlias = await fetch(`${base}/api/skill.md`);
  assert.equal(skillAlias.status, 200);
  assert.equal(await skillAlias.text(), md);
});
