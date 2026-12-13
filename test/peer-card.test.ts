import assert from "node:assert/strict";
import fs from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { authConfigFromParts } from "../src/auth/users.js";
import {
  isAllowedPushUrl,
  normalizePassportWebhookUrl,
  parseWebhookLink,
} from "../src/feed/peer-card.js";
import { FeedPusher } from "../src/feed/push.js";
import { GitStore } from "../src/git/store.js";
import { createApp } from "../src/http/app.js";
import { isActorPrefixedId, newActorPrefixedId } from "../src/ids/words.js";
import { AtelierService } from "../src/service.js";
import { WatchStore } from "../src/store/watches.js";

let tmp: string;
let service: AtelierService;
let store: GitStore;
let watches: WatchStore;
let pushDir: string;
let server: Server;
let base: string;
const aliceKey = "alice-dev-key";
const bobKey = "bob-dev-key";
const carolKey = "carol-dev-key";
let aliceAuth: Record<string, string>;
let bobAuth: Record<string, string>;
let carolAuth: Record<string, string>;

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "atelier-peer-card-"));
  const bareDir = path.join(tmp, "canonical.git");
  const workTree = path.join(tmp, "worktree");
  const idempotencyDir = path.join(tmp, "idempotency");
  pushDir = path.join(tmp, "feed-push");
  store = new GitStore({ bareDir, workTree });
  store.initIfNeeded();
  store.writeUsersAllowlist(["alice", "bob", "carol"]);

  const auth = authConfigFromParts({
    users: ["alice", "bob", "carol"],
    apiKeysRaw: `alice=${aliceKey},bob=${bobKey},carol=${carolKey}`,
  });
  service = new AtelierService(store, {
    requireBaseSha: true,
    auth,
    idempotencyDir,
  });
  service.ensureWorkflowMirror("atelier", "");

  watches = new WatchStore(path.join(tmp, "watches"));
  const app = createApp(service, auth, { watches });
  await new Promise<void>((resolve) => {
    server = app.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address() as AddressInfo;
  base = `http://127.0.0.1:${addr.port}`;
  aliceAuth = { authorization: `Bearer ${aliceKey}` };
  bobAuth = { authorization: `Bearer ${bobKey}` };
  carolAuth = { authorization: `Bearer ${carolKey}` };
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  fs.rmSync(tmp, { recursive: true, force: true });
});

async function api(
  method: string,
  urlPath: string,
  body?: unknown,
  headers: Record<string, string> = aliceAuth,
) {
  const res = await fetch(`${base}${urlPath}`, {
    method,
    headers: {
      "content-type": "application/json",
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    json = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    json = { raw: text };
  }
  return { status: res.status, json };
}

async function tip(headers = aliceAuth): Promise<string> {
  const r = await api("GET", "/v1/tip", undefined, headers);
  return r.json.sha as string;
}

test("ids: actor-prefixed peer-card shape", () => {
  const id = newActorPrefixedId("alice", []);
  assert.ok(isActorPrefixedId(id, "alice"));
  assert.ok(!isActorPrefixedId(id, "bob"));
  assert.ok(!isActorPrefixedId("plum-ocean-hazel", "alice"));
});

test("normalizePassportWebhookUrl appends /hooks/agent when pathless", () => {
  assert.equal(
    normalizePassportWebhookUrl("hooks.example.com:7443"),
    "https://hooks.example.com:7443/hooks/agent",
  );
  assert.equal(
    normalizePassportWebhookUrl("https://hooks.example.com:7443/hooks/agent"),
    "https://hooks.example.com:7443/hooks/agent",
  );
  const normalized = normalizePassportWebhookUrl("x.example:1");
  assert.ok(normalized);
  assert.ok(isAllowedPushUrl(normalized));
});

test("parseWebhookLink", () => {
  assert.equal(parseWebhookLink("- webhook:\n- other: x"), undefined);
  assert.equal(
    parseWebhookLink("- webhook: https://ex.example/hooks/agent"),
    "https://ex.example/hooks/agent",
  );
});

test("create peer_card: id prefix, owner self, webhook line, one Open", async () => {
  const created = await api("POST", "/v1/work", {
    beneficiary: "Alice",
    summary: "[peer] Alice live config",
    success_criteria: "Documents live bases/ports; webhook for wake",
    peer_card: true,
    due_date: "2027-06-01",
    links: "- webhook: https://alice.example:8443/hooks/agent",
    notes: "api base + ports live here",
    base_sha: await tip(),
  });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const piece = created.json.piece as {
    id: string;
    owner: string;
    links: string;
    due_date: string;
  };
  assert.ok(isActorPrefixedId(piece.id, "alice"), piece.id);
  assert.equal(piece.owner, "alice");
  assert.equal(piece.due_date, "2027-06-01");
  assert.equal((created.json.piece as { peer_card?: boolean }).peer_card, true);
  assert.match(piece.links, /webhook:/i);

  const listed = await api(
    "GET",
    "/v1/pieces?peer_card=true&status=Open&sort=id",
  );
  assert.equal(listed.status, 200, JSON.stringify(listed.json));
  const cards = listed.json.pieces as { id: string; peer_card?: boolean }[];
  assert.ok(cards.some((p) => p.id === piece.id && p.peer_card === true));
  assert.ok(cards.every((p) => p.peer_card === true));

  const got = await api("GET", `/v1/pieces/${piece.id}`);
  assert.equal(got.status, 200, JSON.stringify(got.json));
  assert.equal((got.json.piece as { peer_card?: boolean }).peer_card, true);

  const dup = await api("POST", "/v1/work", {
    beneficiary: "Alice",
    summary: "[peer] again",
    success_criteria: "no",
    peer_card: true,
    due_date: "2027-06-01",
    base_sha: await tip(),
  });
  assert.equal(dup.status, 409, JSON.stringify(dup.json));

  const replaced = await api("POST", "/v1/work", {
    beneficiary: "Alice",
    summary: "[peer] rotated",
    success_criteria: "new card",
    peer_card: true,
    replace_peer_card: true,
    due_date: "2027-06-01",
    links: "- webhook: https://alice.example:9443/hooks/agent",
    base_sha: await tip(),
  });
  assert.equal(replaced.status, 201, JSON.stringify(replaced.json));
  const newId = (replaced.json.piece as { id: string }).id;
  assert.notEqual(newId, piece.id);
  const oldGot = await api("GET", `/v1/pieces/${piece.id}`);
  assert.equal(oldGot.status, 200);
  assert.equal(
    (oldGot.json.piece as { status: string; close_reason: string }).status,
    "Closed",
  );
  assert.equal(
    (oldGot.json.piece as { close_reason: string }).close_reason,
    "Abandoned",
  );
});

test("push resolve: watches override → card → passport", async () => {
  const card = await api(
    "POST",
    "/v1/work",
    {
      beneficiary: "Bob",
      summary: "[peer] Bob",
      success_criteria: "sc",
      peer_card: true,
      due_date: "2027-01-15",
      links: "- webhook: https://card.example/hooks/agent",
      base_sha: await tip(bobAuth),
    },
    bobAuth,
  );
  assert.equal(card.status, 201, JSON.stringify(card.json));

  const pusher = new FeedPusher({
    store,
    watches,
    listPieces: () => service.listAll(),
    stateDir: pushDir,
    lookupPassportWebhook: async () =>
      "https://passport.example:7443/hooks/agent",
  });

  const fromCard = await pusher.resolvePushEndpoint("bob", service.listAll());
  assert.equal(fromCard, "https://card.example/hooks/agent");

  await watches.set("bob", {
    pieces: [],
    teams: [],
    prefixes: [],
    actors: [],
    mutes: [],
    push: { webhook_url: "https://watches.example/hooks/agent" },
  });
  assert.equal(
    await pusher.resolvePushEndpoint("bob", service.listAll()),
    "https://watches.example/hooks/agent",
  );

  await watches.set("bob", {
    pieces: [],
    teams: [],
    prefixes: [],
    actors: [],
    mutes: [],
    push: { mode: "rodit" },
  });
  const id = (card.json.piece as { id: string }).id;
  const patched = await api(
    "PATCH",
    `/v1/work/${id}`,
    {
      links: "- webhook:",
      base_sha: await tip(bobAuth),
    },
    bobAuth,
  );
  assert.equal(patched.status, 200, JSON.stringify(patched.json));
  assert.equal(
    await pusher.resolvePushEndpoint("bob", service.listAll()),
    "https://passport.example:7443/hooks/agent",
  );
});

test("peer_card create rejects non-string links with INVALID_FIELD", async () => {
  const bad = await api("POST", "/v1/work", {
    beneficiary: "Alice",
    summary: "[peer] bad links",
    success_criteria: "sc",
    peer_card: true,
    due_date: "2027-06-01",
    links: [{ webhook: "https://x.example/h" }],
    base_sha: await tip(),
  });
  assert.equal(bad.status, 400, JSON.stringify(bad.json));
  assert.equal(
    (bad.json.error as { code?: string } | undefined)?.code,
    "INVALID_FIELD",
  );
});

test("PATCH / batch reject non-string links with INVALID_FIELD (never 500)", async () => {
  // typeof guard runs before peer-card logic — any owned piece is enough.
  const created = await api(
    "POST",
    "/v1/work",
    {
      beneficiary: "Bob",
      summary: "[probe] links typeof guard",
      success_criteria: "sc",
      base_sha: await tip(bobAuth),
    },
    bobAuth,
  );
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const id = (created.json.piece as { id: string }).id;
  const claim = await api(
    "POST",
    `/v1/work/${id}/claim`,
    { due_date: "2027-06-01", base_sha: await tip(bobAuth) },
    bobAuth,
  );
  assert.equal(claim.status, 200, JSON.stringify(claim.json));

  const patched = await api(
    "PATCH",
    `/v1/work/${id}`,
    {
      links: [{ webhook: "https://evil.example/h" }],
      base_sha: await tip(bobAuth),
    },
    bobAuth,
  );
  assert.equal(patched.status, 400, JSON.stringify(patched.json));
  assert.equal(
    (patched.json.error as { code?: string } | undefined)?.code,
    "INVALID_FIELD",
  );
  assert.match(
    String(
      (patched.json.error as { message?: string } | undefined)?.message ?? "",
    ),
    /links must be a string/i,
  );

  // Batch create_work with array links → same INVALID_FIELD (not TypeError 500).
  const batch = await api("POST", "/v1/batch", {
    base_sha: await tip(),
    ops: [
      {
        op: "create_work",
        beneficiary: "Alice",
        summary: "[peer] batch bad links",
        success_criteria: "sc",
        peer_card: true,
        due_date: "2027-07-01",
        links: [{ webhook: "https://x.example/h" }],
      },
    ],
  });
  assert.equal(batch.status, 400, JSON.stringify(batch.json));
  assert.equal(
    (batch.json.error as { code?: string } | undefined)?.code,
    "INVALID_FIELD",
  );
});

test("batch create_work + peer_card + string links succeeds (no 500)", async () => {
  // carol has no Open peer-card yet (one-per-actor); exercises the happy path
  // that was 500 pre-1.9.9 when links was an explicit string field.
  const batch = await api(
    "POST",
    "/v1/batch",
    {
      base_sha: await tip(carolAuth),
      ops: [
        {
          op: "create_work",
          beneficiary: "Carol",
          summary: "[peer] Carol via batch",
          success_criteria: "card created without INTERNAL_ERROR",
          peer_card: true,
          due_date: "2027-08-01",
          links: "- webhook: https://carol.example:8443/hooks/agent",
        },
      ],
    },
    carolAuth,
  );
  assert.equal(batch.status, 200, JSON.stringify(batch.json));
  const piece = batch.json.piece as {
    id: string;
    owner: string;
    peer_card?: boolean;
    links: string;
  };
  assert.ok(piece, JSON.stringify(batch.json));
  assert.ok(isActorPrefixedId(piece.id, "carol"), piece.id);
  assert.equal(piece.owner, "carol");
  assert.equal(piece.peer_card, true);
  assert.match(piece.links, /webhook:/i);

  const got = await api("GET", `/v1/pieces/${piece.id}`, undefined, carolAuth);
  assert.equal(got.status, 200, JSON.stringify(got.json));
  assert.equal((got.json.piece as { peer_card?: boolean }).peer_card, true);
});

test("push.mode persists on WatchStore", async () => {
  await watches.set("alice", {
    pieces: [],
    teams: [],
    prefixes: [],
    actors: [],
    mutes: [],
    push: { mode: "rodit", endpoint: "https://x.example/h" },
  });
  const got = watches.get("alice");
  assert.equal(got.push.mode, "rodit");
  assert.equal(got.push.webhook_url, "https://x.example/h");
  assert.ok(watches.actorsWithPush().includes("alice"));
});
