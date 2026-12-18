// Unified search (operator ruling 2026-12-18): q= indexes ALL markdown —
// summary + notes + success_criteria + scope text — across every status,
// with no new route. Previously q= matched summaries only, so anything
// living in a body (NEP-645 characterization, dispositions inside Closed
// pieces) was undiscoverable. Rows matched via q= carry `rev` (exact
// content citation).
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
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "atelier-search-"));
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
  auth = { authorization: "Bearer alice-key" };
});

after(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
  fs.rmSync(tmp, { recursive: true, force: true });
});

async function api(method: string, p: string, body?: unknown) {
  const res = await fetch(`${base}${p}`, {
    method,
    headers: { "content-type": "application/json", ...auth },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json };
}

const tip = async () => (await api("GET", "/v1/tip")).json.sha as string;

async function create(summary: string, extra: Record<string, unknown> = {}) {
  const r = await api("POST", "/v1/work", {
    beneficiary: "alice",
    team: "atelier",
    summary,
    success_criteria: "test fixture",
    base_sha: await tip(),
    ...extra,
  });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  const id = r.json.piece.id as string;
  const claim = await api("POST", `/v1/work/${id}/claim`, {
    due_date: "2030-01-01",
    base_sha: await tip(),
  });
  assert.equal(claim.status, 200, JSON.stringify(claim.json));
  return id;
}

async function patch(id: string, fields: Record<string, unknown>) {
  const r = await api("PATCH", `/v1/work/${id}`, {
    ...fields,
    base_sha: await tip(),
  });
  assert.equal(r.status, 200, JSON.stringify(r.json));
}

const q = async (needle: string) => {
  const r = await api("GET", `/v1/pieces?q=${encodeURIComponent(needle)}`);
  assert.equal(r.status, 200);
  return r.json;
};

test("q= matches notes bodies, not just summaries", async () => {
  const id = await create("[infra] search fixture A");
  await patch(id, {
    notes: "Full characterization lives here: TOKENNOTES only in the body.",
  });
  const hit = await q("TOKENNOTES");
  assert.equal(hit.total, 1);
  assert.equal(hit.pieces[0].id, id);
  assert.ok(hit.pieces[0].rev, "q= rows carry rev for exact citation");
});

test("q= matches success_criteria and scope text", async () => {
  const crit = await create("[infra] search fixture B");
  await patch(crit, { success_criteria: "verify TOKENCRIT end to end" });
  assert.equal((await q("TOKENCRIT")).total, 1);

  const scoped = await create("[infra] search fixture C");
  await patch(scoped, { scope: "ops/TOKENSCOPE-lane" });
  const scopedHit = await q("TOKENSCOPE");
  assert.equal(scopedHit.total, 1);
  assert.equal(scopedHit.pieces[0].id, scoped);
});

test("q= finds CLOSED pieces' bodies (history stays discoverable)", async () => {
  const id = await create("[infra] search fixture D");
  await patch(id, { notes: "S13 deferred disposition TOKENCLOSED." });
  await api("POST", `/v1/work/${id}/events/complete`, {
    base_sha: await tip(),
  });
  const hit = await q("TOKENCLOSED");
  assert.equal(hit.total, 1);
  assert.equal(hit.pieces[0].id, id);
  assert.equal(hit.pieces[0].status, "Closed");
});

test("q= summary-only strings still work; misses stay misses", async () => {
  const id = await create("[infra] search fixture E TOKENSUMMARY");
  assert.equal((await q("TOKENSUMMARY")).total, 1);
  assert.equal((await q("TOKENNOTHING")).total, 0);
});
