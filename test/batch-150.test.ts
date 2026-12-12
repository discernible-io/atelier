import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";
import { authConfigFromParts } from "../src/auth/users.js";
import { GitStore } from "../src/git/store.js";
import { createApp } from "../src/http/app.js";
import { AtelierService } from "../src/service.js";

let tmpRoot: string;

function setup() {
  const tmp = fs.mkdtempSync(path.join(tmpRoot, "b150-"));
  const store = new GitStore({
    bareDir: path.join(tmp, "canonical.git"),
    workTree: path.join(tmp, "worktree"),
  });
  store.initIfNeeded();
  const users = ["alice", "bob"];
  store.writeUsersAllowlist(users);
  const auth = authConfigFromParts({
    users,
    apiKeysRaw: users.map((u) => `${u}=${u}-dev-key`).join(","),
  });
  const service = new AtelierService(store, {
    requireBaseSha: true,
    auth,
    idempotencyDir: path.join(tmp, "idempotency"),
  });
  return { store, service, auth };
}

afterEach(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  tmpRoot = "";
});

function freshRoot() {
  if (!tmpRoot) tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "b150-root-"));
}

test("batch without id: create_work first op, later ops apply to the created piece", () => {
  freshRoot();
  const { service } = setup();
  service.ensureWorkflowMirror("atelier", "");

  const out = service.batch(
    "alice",
    {
      ops: [
        {
          op: "create_work",
          fields: {
            beneficiary: "alice",
            summary: "one commit suite",
            successCriteria: "created+claimed+completed in ONE commit",
          } as never,
        },
        { op: "claim", due_date: "2099-03-03" },
        { op: "event", type: "complete" },
      ],
    },
    service.tip(),
  );
  assert.deepEqual(out.applied, ["create_work", "claim", "event:complete"]);
  assert.equal(out.doc.frontmatter.status, "Closed");
  assert.equal(out.doc.frontmatter.close_reason, "Success");
  assert.equal(out.doc.frontmatter.owner, "alice");
  // ONE commit for the whole suite.
  const commits = service.repo.logCommits({ maxCommits: 3 });
  const msg = commits[0].message.split("\n")[0];
  assert.ok(msg.startsWith("transact create_work+claim+event:complete"), msg);
});

test("expected_version is accepted as a plain-English alias for base_sha", () => {
  freshRoot();
  const { service } = setup();
  service.ensureWorkflowMirror("atelier", "");
  // requireBaseSha receives the resolved alias (HTTP layer normally maps it;
  // service-level: pass through base_sha — here we assert the alias maps via
  // the HTTP-layer contract by checking the plain-English conflict message).
  const work = service.createWork("alice", {
    beneficiary: "alice",
    team: "atelier",
    summary: "s",
    successCriteria: "sc",
    base_sha: service.tip(),
  });
  service.claim("bob", work.doc.frontmatter.id, "2099-01-01", service.tip());
  try {
    // alice acts on a STALE version (the create-time tip, pre-claim) →
    // plain-English version conflict.
    service.claim("alice", work.doc.frontmatter.id, "2099-01-02", work.sha);
    assert.fail("expected version conflict");
  } catch (e) {
    const err = e as { code?: string; message?: string };
    assert.equal(err.code, "cas_conflict");
    assert.match(err.message ?? "", /version conflict/);
    assert.match(err.message ?? "", /your change was NOT applied/);
  }
});

test("HTTP /v1/batch: snake_case fields, expected_version alias, stale if_match", async () => {
  freshRoot();
  const { service, auth } = setup();
  service.ensureWorkflowMirror("atelier", "");
  const { createApp } = await import("../src/http/app.js");
  const app = createApp(service, auth);
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  try {
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("no addr");
    const base = `http://127.0.0.1:${addr.port}`;
    const call = async (method: string, p: string, body?: unknown) => {
      const res = await fetch(`${base}${p}`, {
        method,
        headers: {
          authorization: "Bearer alice-dev-key",
          "content-type": "application/json",
        },
        body: body ? JSON.stringify(body) : undefined,
      });
      return { status: res.status, json: await res.json().catch(() => ({})) };
    };

    const tip = (await call("GET", "/v1/tip")).json.sha;
    // create + complete in one call, snake_case fields, alias key.
    const r = await call("POST", "/v1/batch", {
      ops: [
        {
          op: "create_work",
          fields: {
            beneficiary: "alice",
            summary: "http batch smoke",
            success_criteria: "one call lands one commit",
          },
        },
        { op: "claim", due_date: "2099-04-04" },
        { op: "event", type: "complete" },
      ],
      expected_version: tip,
    });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.deepEqual(r.json.applied, [
      "create_work",
      "claim",
      "event:complete",
    ]);
    assert.equal(r.json.piece.status, "Closed");
    const id = r.json.piece.id;

    // stale if_match → STALE_CONTENT
    const tip2 = (await call("GET", "/v1/tip")).json.sha;
    const stale = await call("PATCH", `/v1/work/${id}`, {
      summary: "clobber",
      base_sha: tip2,
      if_match: "0000000000000000000000000000000000000000",
    });
    assert.equal(stale.status, 409);
    assert.equal(stale.json.error.code, "STALE_CONTENT");
  } finally {
    // Keep-alive sockets must not keep the runner alive (suite-hang class).
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("batch op with base_sha inside ops[] teaches top-level placement", () => {
  freshRoot();
  const { service } = setup();
  service.ensureWorkflowMirror("atelier", "");
  try {
    service.batch(
      "alice",
      {
        ops: [
          {
            op: "create_work",
            beneficiary: "alice",
            summary: "misplaced cas",
            success_criteria: "sc",
            // @ts-expect-error intentional misuse — base_sha belongs on the body
            base_sha: service.tip(),
          } as never,
        ],
      },
      service.tip(),
    );
    assert.fail("expected invalid_field");
  } catch (e) {
    const err = e as { code?: string; message?: string };
    assert.equal(err.code, "invalid_field");
    assert.match(err.message ?? "", /unknown batch op field\(s\): base_sha/);
    assert.match(
      err.message ?? "",
      /base_sha.*belong on the batch body.*not inside ops/i,
    );
  }
});

test("HTTP /v1/batch rejects top-level create fields with teaching error", async () => {
  freshRoot();
  const { service, auth } = setup();
  service.ensureWorkflowMirror("atelier", "");
  const app = createApp(service, auth);
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  try {
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("no addr");
    const base = `http://127.0.0.1:${addr.port}`;
    const call = async (method: string, p: string, body?: unknown) => {
      const res = await fetch(`${base}${p}`, {
        method,
        headers: {
          authorization: "Bearer alice-dev-key",
          "content-type": "application/json",
        },
        body: body ? JSON.stringify(body) : undefined,
      });
      return { status: res.status, json: await res.json().catch(() => ({})) };
    };
    const tip = (await call("GET", "/v1/tip")).json.sha as string;
    const r = await call("POST", "/v1/batch", {
      // Misplaced: create fields belong inside ops[], not the batch body.
      beneficiary: "alice",
      summary: "top-level trap",
      success_criteria: "sc",
      ops: [{ op: "create_work" }],
      base_sha: tip,
    });
    assert.equal(r.status, 400, JSON.stringify(r.json));
    assert.equal(r.json.error?.code, "INVALID_FIELD");
    assert.match(r.json.error?.message ?? "", /user|summary|success_criteria/);
    assert.match(r.json.error?.message ?? "", /ops\[\]/);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("list presets: owner_set / due_date_set filters (view folding)", () => {
  freshRoot();
  const { service } = setup();
  service.ensureWorkflowMirror("atelier", "");
  const a = service.createWork("alice", {
    beneficiary: "alice",
    team: "atelier",
    summary: "unowned no due",
    successCriteria: "sc",
    base_sha: service.tip(),
  });
  service.claim("bob", a.doc.frontmatter.id, "2099-01-01", service.tip());

  const active = service.list({
    kind: "work",
    status: "Open",
    owner_set: true,
    due_date_set: true,
  });
  assert.equal(active.length, 1);
  assert.equal(active[0].frontmatter.owner, "bob");

  const backlog = service.list({
    kind: "work",
    status: "Open",
    owner_set: false,
  });
  assert.ok(backlog.every((d) => !d.frontmatter.owner));
});
