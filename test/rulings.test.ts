// Ruling 4 (past dates) + null-byte id strictness (round minors).
// Ruling 4: create/claim reject due_date before today (400 INVALID_DUE_DATE);
// PATCH rejects only a CHANGE to a past value — a legacy past date (seeded
// here the way the 26 Closed [Doc] pieces carry 1970) round-trips untouched
// so old pieces stay editable. 2099-12-31 stays the long-lived convention.
import assert from "node:assert/strict";
import { execSync } from "node:child_process";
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
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "atelier-rulings-"));
  const bareDir = path.join(tmp, "canonical.git");
  const workTree = path.join(tmp, "worktree");
  execSync(
    `git init -q --bare ${bareDir} && git clone -q ${bareDir} ${workTree}`,
  );
  execSync(
    `git -C ${workTree} config user.email t@t && git -C ${workTree} config user.name t`,
  );
  execSync(`mkdir -p ${workTree}/work ${workTree}/teams`);
  // A legacy piece carrying a past due_date (pre-ruling history).
  fs.writeFileSync(
    path.join(workTree, "work", "legacy-ruling-seed.md"),
    `---\nid: legacy-ruling-seed\nkind: work\nstatus: Open\nteam: atelier\ndue_date: "1970-01-01"\n---\n## Summary\n\nlegacy past-date fixture\n\n## Success Criteria\n\nx\n\n## Notes\n\nbody\n\n## Links\n`,
  );
  const msg = path.join(tmp, "m.txt");
  fs.writeFileSync(msg, "seed legacy\n\nActor: seeder\n");
  execSync(`git -C ${workTree} add -A && git -C ${workTree} commit -qF ${msg}`);
  execSync(`git -C ${workTree} push -q origin HEAD:main`);

  const store = new GitStore({ bareDir, workTree });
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

test("create rejects a past due_date (400 INVALID_DUE_DATE)", async () => {
  const r = await api("POST", "/v1/work", {
    beneficiary: "alice",
    team: "atelier",
    summary: "[infra] past-date create",
    success_criteria: "x",
    due_date: "2020-01-01",
    base_sha: await tip(),
  });
  assert.equal(r.status, 400);
  assert.equal(r.json.error.code, "INVALID_DUE_DATE");
  assert.match(r.json.error.message, /past/);
});

test("create accepts today and 2099-12-31 (long-lived convention)", async () => {
  const today = new Date().toISOString().slice(0, 10);
  for (const due of [today, "2099-12-31"]) {
    const r = await api("POST", "/v1/work", {
      beneficiary: "alice",
      team: "atelier",
      summary: `[infra] due ${due}`,
      success_criteria: "x",
      due_date: due,
      base_sha: await tip(),
    });
    assert.equal(r.status, 201, JSON.stringify(r.json));
  }
});

test("claim rejects a past due_date", async () => {
  const created = await api("POST", "/v1/work", {
    beneficiary: "alice",
    team: "atelier",
    summary: "[infra] past-date claim",
    success_criteria: "x",
    base_sha: await tip(),
  });
  assert.equal(created.status, 201);
  const id = created.json.piece.id as string;
  const r = await api("POST", `/v1/work/${id}/claim`, {
    due_date: "2020-01-01",
    base_sha: await tip(),
  });
  assert.equal(r.status, 400);
  assert.equal(r.json.error.code, "INVALID_DUE_DATE");
});

test("patch rejects CHANGING due_date to a past value", async () => {
  const created = await api("POST", "/v1/work", {
    beneficiary: "alice",
    team: "atelier",
    summary: "[infra] past-date patch",
    success_criteria: "x",
    base_sha: await tip(),
  });
  assert.equal(created.status, 201);
  const id = created.json.piece.id as string;
  const claim = await api("POST", `/v1/work/${id}/claim`, {
    due_date: "2099-12-31",
    base_sha: await tip(),
  });
  assert.equal(claim.status, 200, JSON.stringify(claim.json));
  const r = await api("PATCH", `/v1/work/${id}`, {
    due_date: "2020-01-01",
    base_sha: await tip(),
  });
  assert.equal(r.status, 400);
  assert.equal(r.json.error.code, "INVALID_DUE_DATE");
});

test("legacy past due_date round-trips untouched (whole-field echo patch)", async () => {
  const r = await api("PATCH", "/v1/work/legacy-ruling-seed", {
    owner: "alice",
    due_date: "1970-01-01",
    base_sha: await tip(),
  });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const got = await api("GET", "/v1/pieces/legacy-ruling-seed");
  assert.equal(got.json.piece.due_date, "1970-01-01");
});

test("null-byte / control-char ids are rejected with 400 (not silently transformed)", async () => {
  const r = await api("GET", "/v1/pieces/foo%00bar");
  assert.equal(r.status, 400);
  assert.equal(r.json.error.code, "INVALID_PIECE");
});

test("int-typed base_sha -> 400 INVALID_FIELD naming the shape (not a misleading 409)", async () => {
  // fruit-femur-flag refinement (Hermes): a numeric CAS cursor used to fall
  // through to the CAS check and return 409 CAS_CONFLICT "you expected
  // 12345, latest is ..." — a request-shape error masquerading as a
  // version conflict, sending clients into a retry loop.
  const r = await api("POST", "/v1/work", {
    beneficiary: "alice",
    team: "atelier",
    summary: "[infra] int base_sha",
    success_criteria: "x",
    base_sha: 12345,
  });
  assert.equal(r.status, 400);
  assert.equal(r.json.error.code, "INVALID_FIELD");
  assert.match(r.json.error.message, /must be a sha string/);
  assert.match(r.json.error.message, /12345/);
});
