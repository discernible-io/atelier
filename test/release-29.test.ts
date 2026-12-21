// Release 2.9.0 regression tests: teams events alias + JSON 404 envelope (I-3/I-5),
// nonce hint (I-6), list ?scope= + feed envelope scope (I-1 cheap half),
// deep health mode.
import assert from "node:assert/strict";
import fs from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { authConfigFromParts } from "../src/auth/users.js";
import { GitStore } from "../src/git/store.js";
import { createApp } from "../src/http/app.js";
import { AtelierService } from "../src/service.js";
import { WatchStore } from "../src/store/watches.js";

let tmp: string;
let server: Server;
let base: string;
let auth: Record<string, string>;

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "atelier-r29-"));
  const bareDir = path.join(tmp, "canonical.git");
  const workTree = path.join(tmp, "worktree");
  const store = new GitStore({ bareDir, workTree });
  store.initIfNeeded();
  store.writeUsersAllowlist(["alice"]);

  const authCfg = authConfigFromParts({
    users: ["alice"],
    apiKeysRaw: "alice=alice-key",
    userRoditsRaw: "",
  });
  const watches = new WatchStore(path.join(tmp, "watches"));
  const service = new AtelierService(store, {
    requireBaseSha: true,
    auth: authCfg,
    idempotencyDir: path.join(tmp, "idempotency"),
    watches,
  });
  service.ensureWorkflowMirror("atelier", "");
  const app = createApp(service, authCfg, { watches });
  await new Promise<void>((resolve) => {
    server = app.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address() as AddressInfo;
  base = `http://127.0.0.1:${addr.port}`;
  auth = {
    authorization: "Bearer alice-key",
    "content-type": "application/json",
  };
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
  headers: Record<string, string> = auth,
) {
  const res = await fetch(`${base}${p}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  const ct = res.headers.get("content-type") ?? "";
  return { status: res.status, json, ct };
}

const tip = async () => (await api("GET", "/v1/tip")).json.sha as string;

test("I-3: teams events alias fires status transitions on the natural URL", async () => {
  const created = await api("POST", "/v1/teams", {
    name: "alias-team-x1",
    beneficiary: "alice",
    summary: "alias fixture",
    success_criteria: "t",
    base_sha: await tip(),
  });
  assert.equal(created.status, 201);
  // The route takes the team PIECE id (word-word-word), not the display name.
  const teamId = created.json.piece.id as string;
  // Teams are born Closed/Authoritative; reopen first (1.9.11 lifecycle).
  const reopen = await api(
    "POST",
    `/v1/teams/${teamId}/events/unsatisfactory`,
    {
      base_sha: await tip(),
    },
  );
  assert.equal(reopen.status, 200, JSON.stringify(reopen.json.error ?? {}));
  // Open team -> communicate via the alias (4.0.0: a peer closing event —
  // one step; complete-then-communicate is no longer a transition).
  const auth = await api("POST", `/v1/teams/${teamId}/events/communicate`, {
    base_sha: await tip(),
  });
  assert.equal(auth.status, 200, JSON.stringify(auth.json.error ?? {}));
  assert.equal(auth.json.piece.status, "Closed");
  assert.equal(auth.json.piece.close_reason, "Authoritative");
  // complete also still closes (to Success) from a fresh reopen.
  const reopen2 = await api(
    "POST",
    `/v1/teams/${teamId}/events/unsatisfactory`,
    { base_sha: await tip() },
  );
  assert.equal(reopen2.status, 200);
  const done = await api("POST", `/v1/teams/${teamId}/events/complete`, {
    base_sha: await tip(),
  });
  assert.equal(done.status, 200);
  assert.equal(done.json.piece.status, "Closed");
  assert.equal(done.json.piece.close_reason, "Success");
});

test("I-5: unmatched routes answer the JSON error envelope, never HTML", async () => {
  const r = await api("GET", "/v1/definitely-not-a-route");
  assert.equal(r.status, 404);
  assert.match(r.ct, /application\/json/);
  assert.equal(r.json.error.code, "NOT_FOUND");
  assert.ok(r.json.requestId, "envelope carries requestId");
  assert.match(r.json.error.message, /no route: GET/);
});

test("HTTP MCP is 401 with or without Bearer (not 404 after auth)", async () => {
  const unauth = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(unauth.status, 401);
  const unauthJson = await unauth.json();
  assert.equal(unauthJson.error.code, "UNAUTHORIZED");

  const authed = await api("POST", "/mcp", {});
  assert.equal(authed.status, 401);
  assert.equal(authed.json.error.code, "UNAUTHORIZED");
  assert.match(authed.json.error.message, /no HTTP MCP/);

  const wellKnown = await api("GET", "/.well-known/mcp.json");
  assert.equal(wellKnown.status, 401);
});

test("I-6: login timestamp response carries the signing hint", async () => {
  const res = await fetch(`${base}/api/login/timestamp`);
  const json = await res.json().catch(() => ({}));
  assert.equal(json.requestId !== undefined, true);
  // hint is present when the nonce challenge path runs; a bare-timestamp
  // fallback (older SDK / disabled federated auth) carries none.
  if (json.nonce) {
    assert.match(json.hint ?? "", /identifier \+ timestamp_iso \+ nonce/);
  }
});

test("I-1: list ?scope= exact filter", async () => {
  const t0 = await tip();
  const a = await api("POST", "/v1/work", {
    beneficiary: "alice",
    team: "atelier",
    summary: "[infra] scoped piece A",
    success_criteria: "x",
    scope: "gtm/probe29",
    base_sha: t0,
  });
  assert.equal(a.status, 201);
  await api("POST", "/v1/work", {
    beneficiary: "alice",
    team: "atelier",
    summary: "[infra] unscoped piece B",
    success_criteria: "x",
    base_sha: await tip(),
  });
  const hit = await api("GET", "/v1/pieces?scope=gtm%2Fprobe29");
  assert.equal(hit.json.total, 1);
  assert.equal(hit.json.pieces[0].id, a.json.piece.id);
  const miss = await api("GET", "/v1/pieces?scope=nope%2Fnothing");
  assert.equal(miss.json.total, 0);
});

test("I-1: feed event envelopes carry scope for exact client-side filtering", async () => {
  const t0 = await tip();
  const created = await api("POST", "/v1/work", {
    beneficiary: "alice",
    team: "atelier",
    summary: "[infra] scoped feed fixture",
    success_criteria: "x",
    scope: "ops/probe29",
    base_sha: t0,
  });
  assert.equal(created.status, 201);
  const f = await api("GET", `/v1/feed?since=${encodeURIComponent(t0)}`);
  const ev = (f.json.events ?? []).find(
    (e: { piece: string }) => e.piece === created.json.piece.id,
  );
  assert.ok(ev, "create event present");
  assert.equal(ev.scope, "ops/probe29");
  const unscoped = await api("POST", "/v1/work", {
    beneficiary: "alice",
    team: "atelier",
    summary: "[infra] unscoped feed fixture",
    success_criteria: "x",
    base_sha: await tip(),
  });
  const f2 = await api("GET", `/v1/feed?since=${encodeURIComponent(t0)}`);
  const ev2 = (f2.json.events ?? []).find(
    (e: { piece: string }) => e.piece === unscoped.json.piece.id,
  );
  assert.equal(ev2.scope, null);
});

test("4.0.1: ?deep=1 rejected loudly (400 INVALID_FIELD), not silently ignored", async () => {
  const h = await api("GET", "/v1/feed/health?deep=1");
  assert.equal(h.status, 400);
  assert.equal(h.json.error.code, "INVALID_FIELD");
  assert.match(h.json.error.message, /deep= was removed in 3.0.0/);
  const fast = await api("GET", "/v1/feed/health");
  assert.equal(fast.json.healthy, true);
  assert.equal(fast.json.walk_cap, 100);
  assert.equal(fast.json.doc_changes, fast.json.events_projected);
});
