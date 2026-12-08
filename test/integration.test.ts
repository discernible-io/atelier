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
  store.writeUsersAllowlist(["alice", "bob"]);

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

  const incomplete = await api("POST", "/v1/teams", {
    name: "t",
    base_sha: tip.json.sha,
  });
  assert.equal(incomplete.status, 400);
  assert.equal(incomplete.json.error.code, "INVALID_DOCUMENT");

  const emptyBody = await api("POST", "/v1/teams", {
    base_sha: tip.json.sha,
  });
  assert.equal(emptyBody.status, 400);
  assert.equal(emptyBody.json.error.code, "INVALID_DOCUMENT");

  const team = await api("POST", "/v1/teams", {
    name: "platform",
    user: "alice",
    summary: "Platform",
    success_criteria: "ok",
    base_sha: tip.json.sha,
  });
  assert.equal(team.status, 201);
  assert.equal(team.json.doc.status, "Closed");
  assert.equal(team.json.doc.close_reason, "Authoritative");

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

  const nickWork = await api("POST", "/v1/work", {
    user: "mateo",
    team: team.json.doc.id,
    summary: "nickname ok",
    success_criteria: "x",
    base_sha: work.json.tip,
  });
  assert.equal(nickWork.status, 201);
  assert.equal(nickWork.json.doc.user, "mateo");
  assert.equal(nickWork.json.doc.rodit_id, "alice");

  const unknownOwner = await api("POST", "/v1/work", {
    user: "mateo",
    owner: "eve",
    team: team.json.doc.id,
    summary: "bad owner",
    success_criteria: "x",
    base_sha: nickWork.json.tip,
  });
  assert.equal(unknownOwner.status, 400);
  assert.equal(unknownOwner.json.error.code, "UNKNOWN_ACTOR");

  const immutable = await api("PATCH", `/v1/work/${nickWork.json.doc.id}`, {
    rodit_id: "eve",
    base_sha: nickWork.json.tip,
  });
  assert.equal(immutable.status, 400);
  assert.equal(immutable.json.error.code, "INVALID_DOCUMENT");

  const claimed = await api("POST", `/v1/work/${work.json.doc.id}/claim`, {
    due_date: "2000-01-01",
    base_sha: nickWork.json.tip,
  });
  assert.equal(claimed.status, 200);
  assert.ok(claimed.json.warnings.includes("overdue_active"));

  const got = await api("GET", `/v1/docs/${work.json.doc.id}`);
  assert.ok(got.json.warnings.includes("overdue_active"));

  const hist = await api("GET", `/v1/docs/${work.json.doc.id}/history`);
  assert.ok(hist.json.events.length >= 1);
  assert.ok(Array.isArray(hist.json.commits));

  const bogus = await api("POST", `/v1/work/${work.json.doc.id}/events/bogus`, {
    base_sha: claimed.json.tip,
  });
  assert.equal(bogus.status, 400);
  assert.equal(bogus.json.error.code, "INVALID_EVENT");
  assert.match(bogus.json.error.message, /unknown event type/);

  const tipAfterBogus = await api("GET", "/v1/tip");
  assert.equal(tipAfterBogus.json.sha, claimed.json.tip);

  const done = await api(
    "POST",
    `/v1/work/${work.json.doc.id}/events/complete`,
    { base_sha: claimed.json.tip },
  );
  assert.equal(done.status, 200);
  assert.equal(done.json.doc.status, "Closed");
  assert.equal(done.json.doc.close_reason, "Completed");

  const forged = await api("PATCH", `/v1/work/${work.json.doc.id}`, {
    approved_by: "bob",
    base_sha: done.json.tip,
  });
  assert.equal(forged.status, 403);

  const approved = await api("PATCH", `/v1/work/${work.json.doc.id}`, {
    approved_by: "alice",
    base_sha: done.json.tip,
  });
  assert.equal(approved.status, 200);
  assert.equal(approved.json.doc.approved_by, "alice");

  const authoritative = await api(
    "POST",
    `/v1/work/${work.json.doc.id}/events/communicate`,
    { base_sha: approved.json.tip },
  );
  assert.equal(authoritative.status, 200);
  assert.equal(authoritative.json.doc.status, "Closed");
  assert.equal(authoritative.json.doc.close_reason, "Authoritative");
  assert.equal(authoritative.json.doc.approved_by, "alice");

  const reopen = await api(
    "POST",
    `/v1/work/${work.json.doc.id}/events/unsatisfactory`,
    { base_sha: authoritative.json.tip },
  );
  assert.equal(reopen.status, 200);
  assert.equal(reopen.json.doc.status, "Open");
  assert.equal(reopen.json.doc.close_reason, null);
  assert.equal(reopen.json.doc.approved_by, "alice");
});

test("list docs filter and sort", async () => {
  const tip = await api("GET", "/v1/tip");
  const team = await api("POST", "/v1/teams", {
    name: "query-team",
    user: "alice",
    summary: "Query team",
    success_criteria: "ok",
    base_sha: tip.json.sha,
  });
  assert.equal(team.status, 201);

  const w1 = await api("POST", "/v1/work", {
    user: "alice",
    team: team.json.doc.id,
    summary: "Later due",
    success_criteria: "done",
    base_sha: team.json.tip,
  });
  assert.equal(w1.status, 201);
  const claim1 = await api("POST", `/v1/work/${w1.json.doc.id}/claim`, {
    due_date: "2099-06-01",
    base_sha: w1.json.tip,
  });
  assert.equal(claim1.status, 200);

  const w2 = await api(
    "POST",
    "/v1/work",
    {
      user: "bob",
      team: team.json.doc.id,
      summary: "Earlier due",
      success_criteria: "done",
      base_sha: claim1.json.tip,
    },
    { authorization: "Bearer bob-dev-key" },
  );
  assert.equal(w2.status, 201);
  const claim2 = await api(
    "POST",
    `/v1/work/${w2.json.doc.id}/claim`,
    { due_date: "2099-01-01", base_sha: w2.json.tip },
    { authorization: "Bearer bob-dev-key" },
  );
  assert.equal(claim2.status, 200);

  const byOwner = await api(
    "GET",
    "/v1/docs?kind=work&owner=bob&sort=due_date&order=asc",
  );
  assert.equal(byOwner.status, 200);
  assert.equal(byOwner.json.query.owner, "bob");
  assert.ok(byOwner.json.docs.length >= 1);
  assert.ok(
    byOwner.json.docs.every((d: { owner: string }) => d.owner === "bob"),
  );

  const ordered = await api(
    "GET",
    `/v1/docs?kind=work&team=${encodeURIComponent(team.json.doc.id)}&status=Open&sort=due_date&order=asc`,
  );
  assert.equal(ordered.status, 200);
  const ids = ordered.json.docs.map((d: { id: string }) => d.id);
  const i1 = ids.indexOf(w1.json.doc.id);
  const i2 = ids.indexOf(w2.json.doc.id);
  assert.ok(i2 >= 0 && i1 >= 0);
  assert.ok(i2 < i1, "earlier due_date should sort first");

  const unowned = await api("GET", "/v1/docs?kind=work&owner=&status=Open");
  assert.equal(unowned.status, 200);
  assert.equal(unowned.json.query.owner, "");
  assert.ok(unowned.json.docs.every((d: { owner: string }) => d.owner === ""));

  const bad = await api("GET", "/v1/docs?sort=priority");
  assert.equal(bad.status, 400);
  assert.equal(bad.json.error.code, "INVALID_DOCUMENT");
});

test("workflow repair seeds system team and clears drift", async () => {
  const tip = await api("GET", "/v1/tip");
  assert.equal(tip.status, 200);

  const drift = await api("GET", "/v1/workflow/drift");
  assert.equal(drift.status, 200);
  assert.equal(
    drift.json.findings.filter(
      (f: { severity: string }) => f.severity === "error",
    ).length,
    0,
  );

  const systemTeam = await api("GET", "/v1/docs/atelier");
  assert.equal(systemTeam.status, 200);
  assert.equal(systemTeam.json.doc.kind, "team");
  assert.equal(systemTeam.json.doc.id, "atelier");
  assert.equal(systemTeam.json.doc.status, "Closed");
  assert.equal(systemTeam.json.doc.close_reason, "Authoritative");

  const workflow = await api("GET", "/v1/docs/WORKFLOW");
  assert.equal(workflow.status, 200);
  assert.equal(workflow.json.doc.kind, "workflow");
  assert.equal(workflow.json.doc.status, "Closed");
  assert.equal(workflow.json.doc.close_reason, "Authoritative");

  const work = await api("POST", "/v1/work", {
    user: "alice",
    team: "atelier",
    summary: "Uses system team",
    success_criteria: "linked",
    base_sha: tip.json.sha,
  });
  assert.equal(work.status, 201);
  assert.equal(work.json.doc.team, "atelier");
});

test("proposals list is scoped; cross-actor promote forbidden", async () => {
  const mine = await api("GET", "/v1/proposals");
  assert.equal(mine.status, 200);
  assert.ok(Array.isArray(mine.json.refs));
  assert.ok(
    mine.json.refs.every((r: string) =>
      r.startsWith("refs/heads/agent/alice/"),
    ),
  );

  const foreign = await api("GET", "/v1/proposals?actor=bob");
  assert.equal(foreign.status, 403);

  const asBob = await api("GET", "/v1/proposals", undefined, {
    authorization: "Bearer bob-dev-key",
  });
  assert.equal(asBob.status, 200);
  assert.ok(
    asBob.json.refs.every((r: string) => r.startsWith("refs/heads/agent/bob/")),
  );

  const tip = await api("GET", "/v1/tip");
  const promote = await api("POST", "/v1/proposals/promote", {
    ref: "refs/heads/agent/bob/nope",
    base_sha: tip.json.sha,
    message: "should fail",
  });
  assert.equal(promote.status, 403);
  assert.equal(promote.json.error.code, "FORBIDDEN");
});

test("open claim takeover and owner-gated edit", async () => {
  const tip = await api("GET", "/v1/tip");
  const team = await api("POST", "/v1/teams", {
    name: "squad",
    user: "alice",
    summary: "Squad",
    success_criteria: "ship",
    base_sha: tip.json.sha,
  });
  assert.equal(team.status, 201);
  assert.match(team.json.doc.links || "", /- member: alice/);

  const work = await api("POST", "/v1/work", {
    user: "alice",
    team: team.json.doc.id,
    summary: "team queue",
    success_criteria: "claimed",
    base_sha: team.json.tip,
  });
  assert.equal(work.status, 201);

  const claimed = await api("POST", `/v1/work/${work.json.doc.id}/claim`, {
    due_date: "2099-06-01",
    base_sha: work.json.tip,
  });
  assert.equal(claimed.status, 200);

  const toTeam = await api("PATCH", `/v1/work/${work.json.doc.id}`, {
    owner: team.json.doc.id,
    due_date: "2099-06-01",
    base_sha: claimed.json.tip,
  });
  assert.equal(toTeam.status, 200);
  assert.equal(toTeam.json.doc.owner, team.json.doc.id);

  // Any allowlisted actor may claim without joining the team.
  const bobClaim = await api(
    "POST",
    `/v1/work/${work.json.doc.id}/claim`,
    { due_date: "2099-07-01", base_sha: toTeam.json.tip },
    { authorization: "Bearer bob-dev-key" },
  );
  assert.equal(bobClaim.status, 200);
  assert.equal(bobClaim.json.doc.owner, "bob");
  assert.equal(bobClaim.json.doc.due_date, "2099-07-01");

  const aliceDenied = await api("PATCH", `/v1/work/${work.json.doc.id}`, {
    summary: "stolen edit",
    base_sha: bobClaim.json.tip,
  });
  assert.equal(aliceDenied.status, 403);
  assert.equal(aliceDenied.json.error.code, "NOT_OWNER");

  const bobPatch = await api(
    "PATCH",
    `/v1/work/${work.json.doc.id}`,
    {
      summary: "bob owns it",
      base_sha: bobClaim.json.tip,
    },
    { authorization: "Bearer bob-dev-key" },
  );
  assert.equal(bobPatch.status, 200);
  assert.equal(bobPatch.json.doc.summary, "bob owns it");

  const join = await api(
    "POST",
    `/v1/teams/${team.json.doc.id}/join`,
    { base_sha: bobPatch.json.tip },
    { authorization: "Bearer bob-dev-key" },
  );
  assert.equal(join.status, 200);
  assert.match(join.json.doc.links || "", /- member: bob/);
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
