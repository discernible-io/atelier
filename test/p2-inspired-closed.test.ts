// P2 regression (fruit-femur-flag): create/patch/duplicate citing a CLOSED
// piece via inspired_by / duplicate_of used to 403-abort the ENTIRE mutation
// (the reciprocal append hit the owner gate on an immutable Closed target).
// Contract now: the caller's mutation succeeds; the reciprocal backlink
// degrades (a Closed piece is history — nobody writes to it); lineage
// survives one-sided on the citing piece's own frontmatter. CC-0005 is
// unchanged for owned OPEN targets.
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
let aliceAuth: Record<string, string>;
let bobAuth: Record<string, string>;

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "atelier-p2-"));
  const bareDir = path.join(tmp, "canonical.git");
  const workTree = path.join(tmp, "worktree");
  const store = new GitStore({ bareDir, workTree });
  store.initIfNeeded();
  store.writeUsersAllowlist(["alice", "bob"]);

  const auth = authConfigFromParts({
    users: ["alice", "bob"],
    apiKeysRaw: "alice=alice-key,bob=bob-key",
    userRoditsRaw: "",
  });
  const watches = new WatchStore(path.join(tmp, "watches"));
  const service = new AtelierService(store, {
    requireBaseSha: true,
    auth,
    idempotencyDir: path.join(tmp, "idempotency"),
    watches,
  });
  service.ensureWorkflowMirror("atelier", "");
  const app = createApp(service, auth, { watches });
  await new Promise<void>((resolve) => {
    server = app.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address() as AddressInfo;
  base = `http://127.0.0.1:${addr.port}`;
  aliceAuth = { authorization: "Bearer alice-key" };
  bobAuth = { authorization: "Bearer bob-key" };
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
  headers: Record<string, string> = aliceAuth,
) {
  const res = await fetch(`${base}${p}`, {
    method,
    headers: { "content-type": "application/json", ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json };
}

const tip = async () =>
  (await api("GET", "/v1/tip", undefined, aliceAuth)).json.sha as string;

async function create(
  actor: Record<string, string>,
  summary: string,
  extra: Record<string, unknown> = {},
) {
  const r = await api(
    "POST",
    "/v1/work",
    {
      beneficiary: "alice",
      team: "atelier",
      summary,
      success_criteria: "test fixture",
      base_sha: await tip(),
      ...extra,
    },
    actor,
  );
  assert.equal(r.status, 201, JSON.stringify(r.json));
  const id = r.json.piece.id as string;
  const claim = await api(
    "POST",
    `/v1/work/${id}/claim`,
    { due_date: "2030-01-01", base_sha: await tip() },
    actor,
  );
  assert.equal(claim.status, 200, JSON.stringify(claim.json));
  return id;
}

test("non-owner create citing a CLOSED piece succeeds; backlink degrades", async () => {
  const closedId = await create(aliceAuth, "[infra] P2 closed parent");
  const completed = await api(
    "POST",
    `/v1/work/${closedId}/events/complete`,
    { base_sha: await tip() },
    aliceAuth,
  );
  assert.equal(completed.status, 200, JSON.stringify(completed.json));

  const citing = await create(bobAuth, "[infra] P2 citing child", {
    inspired_by: closedId,
  });
  const got = await api("GET", `/v1/pieces/${citing}`, undefined, bobAuth);
  assert.equal(got.json.piece.inspired_by, closedId);

  // The Closed target must be untouched: no reciprocal 'inspired' backlink.
  const parent = await api(
    "GET",
    `/v1/pieces/${closedId}`,
    undefined,
    aliceAuth,
  );
  const links = parent.json.piece.links ?? "";
  assert.ok(
    !links.includes(citing),
    `Closed parent must not gain a backlink, got: ${links}`,
  );
});

test("non-owner duplicate event on a CLOSED target succeeds", async () => {
  const closedId = await create(aliceAuth, "[infra] P2 dup target");
  await api(
    "POST",
    `/v1/work/${closedId}/events/complete`,
    { base_sha: await tip() },
    aliceAuth,
  );
  const sourceId = await create(bobAuth, "[infra] P2 dup source");
  const dup = await api(
    "POST",
    `/v1/work/${sourceId}/events/duplicate`,
    { duplicate_of: closedId, base_sha: await tip() },
    bobAuth,
  );
  assert.equal(dup.status, 200, JSON.stringify(dup.json));
  const parent = await api(
    "GET",
    `/v1/pieces/${closedId}`,
    undefined,
    aliceAuth,
  );
  assert.ok(
    !(parent.json.piece.links ?? "").includes(sourceId),
    "Closed duplicate target must not gain a duplicated_by backlink",
  );
});

test("CC-0005 unchanged: owned OPEN target still rejects a non-owner citation", async () => {
  const openOwned = await create(aliceAuth, "[infra] P2 open owned target");
  const res = await api(
    "POST",
    "/v1/work",
    {
      beneficiary: "bob",
      team: "atelier",
      summary: "[infra] P2 must still 403",
      success_criteria: "test fixture",
      base_sha: await tip(),
      inspired_by: openOwned,
    },
    bobAuth,
  );
  assert.equal(res.status, 403, JSON.stringify(res.json));
});

test("batch event duplicate on CLOSED target succeeds (backlink degrades)", async () => {
  const closedId = await create(aliceAuth, "[infra] P2 batch dup target");
  await api(
    "POST",
    `/v1/work/${closedId}/events/complete`,
    { base_sha: await tip() },
    aliceAuth,
  );
  const sourceId = await create(bobAuth, "[infra] P2 batch dup source");
  const batch = await api(
    "POST",
    "/v1/batch",
    {
      base_sha: await tip(),
      ops: [
        {
          op: "event",
          type: "duplicate",
          duplicate_of: closedId,
          id: sourceId,
        },
      ],
    },
    bobAuth,
  );
  assert.equal(batch.status, 200, JSON.stringify(batch.json));
  const got = await api("GET", `/v1/pieces/${sourceId}`, undefined, bobAuth);
  assert.equal(got.json.piece.status, "Closed");
  assert.equal(got.json.piece.duplicate_of, closedId);
  const parent = await api(
    "GET",
    `/v1/pieces/${closedId}`,
    undefined,
    aliceAuth,
  );
  assert.ok(
    !(parent.json.piece.links ?? "").includes(sourceId),
    "Closed batch-duplicate target must not gain a backlink",
  );
});
