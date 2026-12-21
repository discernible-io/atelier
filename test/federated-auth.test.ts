import assert from "node:assert/strict";
import fs from "node:fs";
import type { Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import type { RoditRuntime } from "../src/auth/rodit.js";
import { authConfigFromParts } from "../src/auth/users.js";
import { GitStore } from "../src/git/store.js";
import { createApp } from "../src/http/app.js";
import { AtelierService } from "../src/service.js";

let tmp: string;
let server: Server;
let base: string;
let service: AtelierService;
let auth: ReturnType<typeof authConfigFromParts>;
const apiKey = "alice-dev-key";
const peerTokenId = "AbCdEfGhIjKl";
/** Three-segment JWT shape so dual-bearer middleware routes to Rodit. */
const validRoditJwt = `hdr.${Buffer.from(
  JSON.stringify({ sub: peerTokenId }),
).toString("base64url")}.sig`;

function mockRoditRuntime(): RoditRuntime {
  return {
    sdk: {
      RoditClient: { create: async () => mockClient() },
      validateConfig: () => undefined,
      setExpressSessionStore: () => undefined,
      createLoginTimestampChallenge: async () => ({
        timestamp: Math.floor(Date.now() / 1000),
        timestamp_iso: new Date(
          Math.floor(Date.now() / 1000) * 1000,
        ).toISOString(),
        nonce: "unit-test-nonce-00000000",
      }),
      login_client_withnep413: async (
        _req: unknown,
        res: { json: (b: unknown) => void },
      ) => {
        res.json({ jwt_token: "mock-nep413", roditid: peerTokenId });
      },
      sendError: (
        res: { status: (n: number) => { json: (b: unknown) => void } },
        opts: {
          statusCode: number;
          code: string;
          message: string;
          requestId: string;
        },
      ) => {
        res.status(opts.statusCode).json({
          error: { code: opts.code, message: opts.message },
          requestId: opts.requestId,
          timestamp: new Date().toISOString(),
        });
      },
      errorResponse: { sendError: () => undefined },
      logger: {},
    },
    client: mockClient(),
  };
}

function mockClient() {
  return {
    authenticate: (
      req: {
        user?: Record<string, unknown>;
        headers: { authorization?: string };
      },
      res: {
        status: (n: number) => { json: (b: unknown) => void };
        headersSent: boolean;
      },
      next: (err?: unknown) => void,
    ) => {
      const auth = req.headers.authorization || "";
      if (!auth.includes(validRoditJwt)) {
        res.status(401).json({
          error: { code: "UNAUTHORIZED", message: "invalid rodit jwt" },
        });
        return;
      }
      req.user = {
        sub: `bc=near.org;sc=genaaaa-identyclaw-com.near;sub=${peerTokenId}`,
        // Gate may stamp its own Passport as rodit_id; peer from sub must win.
        rodit_id: "ServerTokn01",
      };
      next();
    },
    login_client: async (
      _req: unknown,
      res: { json: (b: unknown) => void },
    ) => {
      res.json({
        jwt_token: validRoditJwt,
        roditid: peerTokenId,
        requestId: "test",
      });
    },
    getConfigOwnRodit: async () => ({
      own_rodit: { token_id: "ServerTokn01" },
    }),
    logout_client: async (
      _req: unknown,
      res: { json: (b: unknown) => void },
    ) => {
      res.json({ ok: true });
    },
  };
}

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "atelier-fed-"));
  const bareDir = path.join(tmp, "canonical.git");
  const workTree = path.join(tmp, "worktree");
  const idempotencyDir = path.join(tmp, "idempotency");
  const store = new GitStore({ bareDir, workTree });
  store.initIfNeeded();

  const auth = authConfigFromParts({
    users: ["alice", "bob"],
    apiKeysRaw: `alice=${apiKey},bob=bob-dev-key`,
    userRoditsRaw: `alice=${peerTokenId}`,
    roditAuthEnabled: true,
  });
  service = new AtelierService(store, {
    requireBaseSha: false,
    auth,
    idempotencyDir,
  });
  service.ensureWorkflowMirror("atelier", "");

  const app = createApp(service, auth, { rodit: mockRoditRuntime() });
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

test("public login timestamp without Bearer", async () => {
  const res = await fetch(`${base}/api/login/timestamp`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(typeof body.timestamp, "number");
  assert.equal(typeof body.timestamp_iso, "string");
  assert.ok(body.requestId);
});

test("login timestamp returns SDK nonce when the runtime provides one", async () => {
  const res = await fetch(`${base}/api/login/timestamp`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.nonce, "unit-test-nonce-00000000");
  assert.equal(typeof body.timestamp, "number");
  assert.equal(typeof body.timestamp_iso, "string");
  assert.ok(body.requestId);
});

test("login timestamp falls back to timestamp-only when the SDK lacks the challenge helper", async () => {
  const runtime = mockRoditRuntime();
  const { createLoginTimestampChallenge: _omit, ...legacySdk } = runtime.sdk;
  const app = createApp(service, auth, {
    rodit: { ...runtime, sdk: legacySdk },
  });
  await new Promise<void>((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve());
    s.on("listening", () => {
      const addr = s.address();
      if (!addr || typeof addr === "string") throw new Error("no addr");
      void (async () => {
        try {
          const res = await fetch(
            `http://127.0.0.1:${addr.port}/api/login/timestamp`,
          );
          assert.equal(res.status, 200);
          const body = await res.json();
          assert.equal(typeof body.timestamp, "number");
          assert.equal(typeof body.timestamp_iso, "string");
          assert.equal(body.nonce, undefined);
          assert.ok(body.requestId);
        } finally {
          s.close();
          resolve();
        }
      })();
    });
  });
});

test("POST /api/login returns jwt without Bearer", async () => {
  const ts = await fetch(`${base}/api/login/timestamp`).then((r) => r.json());
  const res = await fetch(`${base}/api/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      roditid: peerTokenId,
      timestamp: ts.timestamp,
      base64url_signature: "mock",
    }),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.jwt_token, validRoditJwt);
  assert.equal(body.roditid, peerTokenId);
});

test("API key still authenticates /v1", async () => {
  const res = await fetch(`${base}/v1/tip`, {
    headers: { authorization: `Bearer ${apiKey}` },
  });
  assert.equal(res.status, 200);
});

test("unsigned JWT rejected on /v1", async () => {
  const header = Buffer.from(JSON.stringify({ alg: "none" })).toString(
    "base64url",
  );
  const payload = Buffer.from(JSON.stringify({ sub: peerTokenId })).toString(
    "base64url",
  );
  const res = await fetch(`${base}/v1/tip`, {
    headers: { authorization: `Bearer ${header}.${payload}.` },
  });
  assert.equal(res.status, 401);
});

test("mocked Rodit JWT maps tokenId to alice", async () => {
  const res = await fetch(`${base}/v1/tip`, {
    headers: { authorization: `Bearer ${validRoditJwt}` },
  });
  assert.equal(res.status, 200);
  const tip = await res.json();
  assert.ok(typeof tip.sha === "string");
});

test("JWT POST /mcp is 401, not 404", async () => {
  const unauth = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(unauth.status, 401);

  const res = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${validRoditJwt}`,
      "content-type": "application/json",
    },
    body: "{}",
  });
  assert.equal(res.status, 401);
  const body = await res.json();
  assert.equal(body.error.code, "UNAUTHORIZED");
});

test("openapi documents login paths", async () => {
  const res = await fetch(`${base}/v1/openapi.json`);
  const spec = await res.json();
  assert.equal(
    spec.paths["/api/login/timestamp"].get["x-access-level"],
    "public",
  );
  assert.equal(spec.paths["/api/login"].post["x-access-level"], "public");
});
