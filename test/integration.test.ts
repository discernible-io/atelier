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
    beneficiary: "alice",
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
  assert.equal(incomplete.json.error.code, "INVALID_PIECE");

  const emptyBody = await api("POST", "/v1/teams", {
    base_sha: tip.json.sha,
  });
  assert.equal(emptyBody.status, 400);
  assert.equal(emptyBody.json.error.code, "INVALID_PIECE");

  const team = await api("POST", "/v1/teams", {
    name: "platform",
    beneficiary: "alice",
    summary: "Platform",
    success_criteria: "ok",
    base_sha: tip.json.sha,
  });
  assert.equal(team.status, 201);
  assert.equal(team.json.piece.status, "Closed");
  assert.equal(team.json.piece.close_reason, "Authoritative");

  const badTeam = await api("POST", "/v1/work", {
    beneficiary: "alice",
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
      beneficiary: "alice",
      team: team.json.piece.id,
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
      beneficiary: "alice",
      team: team.json.piece.id,
      summary: "First",
      success_criteria: "done",
      base_sha: team.json.tip,
    },
    { "Idempotency-Key": "work-1" },
  );
  assert.equal(again.status, 201);
  assert.equal(again.json.piece.id, work.json.piece.id);

  const conflict = await api(
    "POST",
    "/v1/work",
    {
      beneficiary: "alice",
      team: team.json.piece.id,
      summary: "Different body same key",
      success_criteria: "done",
      base_sha: team.json.tip,
    },
    { "Idempotency-Key": "work-1" },
  );
  assert.equal(conflict.status, 409);
  assert.equal(conflict.json.error.code, "IDEMPOTENCY_CONFLICT");

  const nickWork = await api("POST", "/v1/work", {
    beneficiary: "mateo",
    team: team.json.piece.id,
    summary: "nickname ok",
    success_criteria: "x",
    base_sha: work.json.tip,
  });
  assert.equal(nickWork.status, 201);
  assert.equal(nickWork.json.piece.beneficiary, "mateo");
  assert.equal(nickWork.json.piece.rodit_id, "alice");

  const unknownOwner = await api("POST", "/v1/work", {
    beneficiary: "mateo",
    owner: "eve",
    team: team.json.piece.id,
    summary: "bad owner",
    success_criteria: "x",
    base_sha: nickWork.json.tip,
  });
  assert.equal(unknownOwner.status, 400);
  assert.equal(unknownOwner.json.error.code, "UNKNOWN_ACTOR");

  const immutable = await api("PATCH", `/v1/work/${nickWork.json.piece.id}`, {
    rodit_id: "eve",
    base_sha: nickWork.json.tip,
  });
  assert.equal(immutable.status, 400);
  assert.equal(immutable.json.error.code, "INVALID_PIECE");

  // Ruling 4: claims set forward-looking due dates — a fresh overdue claim is
  // structurally impossible now; legacy overdue data is covered by the A11
  // derived-event test (feed.test.ts) and the rulings suite.
  const claimed = await api("POST", `/v1/work/${work.json.piece.id}/claim`, {
    due_date: "2099-12-31",
    base_sha: nickWork.json.tip,
  });
  assert.equal(claimed.status, 200);

  const got = await api("GET", `/v1/pieces/${work.json.piece.id}`);
  assert.equal(got.status, 200);

  const hist = await api("GET", `/v1/pieces/${work.json.piece.id}/history`);
  assert.ok(hist.json.events.length >= 1);
  assert.ok(Array.isArray(hist.json.commits));

  const bogus = await api(
    "POST",
    `/v1/work/${work.json.piece.id}/events/bogus`,
    {
      base_sha: claimed.json.tip,
    },
  );
  assert.equal(bogus.status, 400);
  assert.equal(bogus.json.error.code, "INVALID_EVENT");
  assert.match(bogus.json.error.message, /unknown event type/);

  const tipAfterBogus = await api("GET", "/v1/tip");
  assert.equal(tipAfterBogus.json.sha, claimed.json.tip);

  const done = await api(
    "POST",
    `/v1/work/${work.json.piece.id}/events/complete`,
    { base_sha: claimed.json.tip },
  );
  assert.equal(done.status, 200);
  assert.equal(done.json.piece.status, "Closed");
  assert.equal(done.json.piece.close_reason, "Success");

  const forged = await api("PATCH", `/v1/work/${work.json.piece.id}`, {
    approved_by: "bob",
    base_sha: done.json.tip,
  });
  assert.equal(forged.status, 403);

  // 4.0.0: communicate closes from Open (a peer of complete). Reopen the
  // Success-closed piece, approve, then deliver in one closing event.
  const reopenEarly = await api(
    "POST",
    `/v1/work/${work.json.piece.id}/events/unsatisfactory`,
    { base_sha: done.json.tip },
  );
  assert.equal(reopenEarly.status, 200);

  const approved = await api("PATCH", `/v1/work/${work.json.piece.id}`, {
    approved_by: "alice",
    base_sha: reopenEarly.json.tip,
  });
  assert.equal(approved.status, 200);
  assert.equal(approved.json.piece.approved_by, "alice");

  const authoritative = await api(
    "POST",
    `/v1/work/${work.json.piece.id}/events/communicate`,
    { base_sha: approved.json.tip },
  );
  assert.equal(authoritative.status, 200);
  assert.equal(authoritative.json.piece.status, "Closed");
  assert.equal(authoritative.json.piece.close_reason, "Authoritative");
  assert.equal(authoritative.json.piece.approved_by, "alice");

  const reopen = await api(
    "POST",
    `/v1/work/${work.json.piece.id}/events/unsatisfactory`,
    { base_sha: authoritative.json.tip },
  );
  assert.equal(reopen.status, 200);
  assert.equal(reopen.json.piece.status, "Open");
  assert.equal(reopen.json.piece.close_reason, null);
  assert.equal(reopen.json.piece.approved_by, "alice");
});

test("list docs filter and sort", async () => {
  const tip = await api("GET", "/v1/tip");
  const team = await api("POST", "/v1/teams", {
    name: "query-team",
    beneficiary: "alice",
    summary: "Query team",
    success_criteria: "ok",
    base_sha: tip.json.sha,
  });
  assert.equal(team.status, 201);

  const w1 = await api("POST", "/v1/work", {
    beneficiary: "alice",
    team: team.json.piece.id,
    summary: "Later due",
    success_criteria: "done",
    base_sha: team.json.tip,
  });
  assert.equal(w1.status, 201);
  const claim1 = await api("POST", `/v1/work/${w1.json.piece.id}/claim`, {
    due_date: "2099-06-01",
    base_sha: w1.json.tip,
  });
  assert.equal(claim1.status, 200);

  const w2 = await api(
    "POST",
    "/v1/work",
    {
      beneficiary: "bob",
      team: team.json.piece.id,
      summary: "Earlier due",
      success_criteria: "done",
      base_sha: claim1.json.tip,
    },
    { authorization: "Bearer bob-dev-key" },
  );
  assert.equal(w2.status, 201);
  // Claiming is team-scoped: bob joins (self-service) before claiming.
  const bobJoin = await api(
    "POST",
    `/v1/teams/${team.json.piece.id}/join`,
    { base_sha: w2.json.tip },
    { authorization: "Bearer bob-dev-key" },
  );
  assert.equal(bobJoin.status, 200);
  const claim2 = await api(
    "POST",
    `/v1/work/${w2.json.piece.id}/claim`,
    { due_date: "2099-01-01", base_sha: bobJoin.json.tip },
    { authorization: "Bearer bob-dev-key" },
  );
  assert.equal(claim2.status, 200);

  const byOwner = await api(
    "GET",
    "/v1/pieces?kind=work&owner=bob&sort=due_date&order=asc",
  );
  assert.equal(byOwner.status, 200);
  assert.equal(byOwner.json.query.owner, "bob");
  assert.ok(byOwner.json.pieces.length >= 1);
  assert.ok(
    byOwner.json.pieces.every((d: { owner: string }) => d.owner === "bob"),
  );

  const ordered = await api(
    "GET",
    `/v1/pieces?kind=work&team=${encodeURIComponent(team.json.piece.id)}&status=Open&sort=due_date&order=asc`,
  );
  assert.equal(ordered.status, 200);
  const ids = ordered.json.pieces.map((d: { id: string }) => d.id);
  const i1 = ids.indexOf(w1.json.piece.id);
  const i2 = ids.indexOf(w2.json.piece.id);
  assert.ok(i2 >= 0 && i1 >= 0);
  assert.ok(i2 < i1, "earlier due_date should sort first");

  const unowned = await api("GET", "/v1/pieces?kind=work&owner=&status=Open");
  assert.equal(unowned.status, 200);
  assert.equal(unowned.json.query.owner, "");
  assert.ok(
    unowned.json.pieces.every((d: { owner: string }) => d.owner === ""),
  );

  const bad = await api("GET", "/v1/pieces?sort=priority");
  assert.equal(bad.status, 400);
  assert.equal(bad.json.error.code, "INVALID_PIECE");
});

test("list q= / slim rows / next cursor", async () => {
  const tip = await api("GET", "/v1/tip");
  const created = await api("POST", "/v1/work", {
    beneficiary: "alice",
    summary: "FindMeViaQSubstring marker",
    success_criteria: "listed",
    notes: "fat notes body should be omitted by default",
    base_sha: tip.json.sha,
  });
  assert.equal(created.status, 201);
  const id = created.json.piece.id as string;

  const found = await api(
    "GET",
    "/v1/pieces?q=FindMeViaQSubstring&kind=work&limit=10",
  );
  assert.equal(found.status, 200);
  assert.ok(found.json.pieces.some((d: { id: string }) => d.id === id));
  const row = found.json.pieces.find((d: { id: string }) => d.id === id);
  assert.equal(row.notes, undefined);
  assert.equal(row.events, undefined);
  assert.ok(typeof row.summary === "string");

  const fat = await api(
    "GET",
    "/v1/pieces?q=FindMeViaQSubstring&include=notes,events&kind=work",
  );
  assert.equal(fat.status, 200);
  const fatRow = fat.json.pieces.find((d: { id: string }) => d.id === id);
  assert.match(fatRow.notes, /fat notes body/);
  assert.ok(Array.isArray(fatRow.events));

  const page = await api(
    "GET",
    "/v1/pieces?kind=work&sort=id&limit=1&offset=0",
  );
  assert.equal(page.status, 200);
  assert.equal(page.json.truncated, true);
  assert.equal(page.json.next, 1);
  const page2 = await api(
    "GET",
    `/v1/pieces?kind=work&sort=id&limit=1&offset=${page.json.next}`,
  );
  assert.equal(page2.status, 200);
  assert.notEqual(page2.json.pieces[0]?.id, page.json.pieces[0]?.id);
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

  const systemTeam = await api("GET", "/v1/pieces/atelier");
  assert.equal(systemTeam.status, 200);
  assert.equal(systemTeam.json.piece.kind, "team");
  assert.equal(systemTeam.json.piece.id, "atelier");
  assert.equal(systemTeam.json.piece.status, "Closed");
  assert.equal(systemTeam.json.piece.close_reason, "Authoritative");

  const workflow = await api("GET", "/v1/pieces/WORKFLOW");
  assert.equal(workflow.status, 200);
  assert.equal(workflow.json.piece.kind, "workflow");
  assert.equal(workflow.json.piece.status, "Closed");
  assert.equal(workflow.json.piece.close_reason, "Authoritative");

  const work = await api("POST", "/v1/work", {
    beneficiary: "alice",
    team: "atelier",
    summary: "Uses system team",
    success_criteria: "linked",
    base_sha: tip.json.sha,
  });
  assert.equal(work.status, 201);
  assert.equal(work.json.piece.team, "atelier");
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

test("team-scoped claim takeover and owner-gated edit", async () => {
  const tip = await api("GET", "/v1/tip");
  const team = await api("POST", "/v1/teams", {
    name: "squad",
    beneficiary: "alice",
    summary: "Squad",
    success_criteria: "ship",
    base_sha: tip.json.sha,
  });
  assert.equal(team.status, 201);
  assert.match(team.json.piece.links || "", /- member: alice/);

  const work = await api("POST", "/v1/work", {
    beneficiary: "alice",
    team: team.json.piece.id,
    summary: "team queue",
    success_criteria: "claimed",
    base_sha: team.json.tip,
  });
  assert.equal(work.status, 201);

  const claimed = await api("POST", `/v1/work/${work.json.piece.id}/claim`, {
    due_date: "2099-06-01",
    base_sha: work.json.tip,
  });
  assert.equal(claimed.status, 200);

  const toTeam = await api("PATCH", `/v1/work/${work.json.piece.id}`, {
    owner: team.json.piece.id,
    due_date: "2099-06-01",
    base_sha: claimed.json.tip,
  });
  assert.equal(toTeam.status, 200);
  assert.equal(toTeam.json.piece.owner, team.json.piece.id);

  // Claiming is team-scoped: bob must join first (self-service).
  const bobDenied = await api(
    "POST",
    `/v1/work/${work.json.piece.id}/claim`,
    { due_date: "2099-07-01", base_sha: toTeam.json.tip },
    { authorization: "Bearer bob-dev-key" },
  );
  assert.equal(bobDenied.status, 403);
  assert.equal(bobDenied.json.error.code, "NOT_TEAM_MEMBER");

  const join = await api(
    "POST",
    `/v1/teams/${team.json.piece.id}/join`,
    { base_sha: toTeam.json.tip },
    { authorization: "Bearer bob-dev-key" },
  );
  assert.equal(join.status, 200);
  assert.match(join.json.piece.links || "", /- member: bob/);

  const bobClaim = await api(
    "POST",
    `/v1/work/${work.json.piece.id}/claim`,
    { due_date: "2099-07-01", base_sha: join.json.tip },
    { authorization: "Bearer bob-dev-key" },
  );
  assert.equal(bobClaim.status, 200);
  assert.equal(bobClaim.json.piece.owner, "bob");
  assert.equal(bobClaim.json.piece.due_date, "2099-07-01");

  const aliceDenied = await api("PATCH", `/v1/work/${work.json.piece.id}`, {
    summary: "stolen edit",
    base_sha: bobClaim.json.tip,
  });
  assert.equal(aliceDenied.status, 403);
  assert.equal(aliceDenied.json.error.code, "NOT_OWNER");

  const bobPatch = await api(
    "PATCH",
    `/v1/work/${work.json.piece.id}`,
    {
      summary: "bob owns it",
      base_sha: bobClaim.json.tip,
    },
    { authorization: "Bearer bob-dev-key" },
  );
  assert.equal(bobPatch.status, 200);
  assert.equal(bobPatch.json.piece.summary, "bob owns it");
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
  // Privileged OpenAPI scope scheme removed; only BearerAuth remains.
  assert.equal(spec.paths["/v1/ops/breakglass"], undefined);
  assert.equal(spec.paths["/v1/views/{name}"], undefined);
  assert.equal(spec.paths["/v1/work/{id}/transact"], undefined);
  assert.ok(spec.components.securitySchemes.BearerAuth);
  assert.equal(
    spec.components.securitySchemes.AtelierPrivilegedRoutes,
    undefined,
  );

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
