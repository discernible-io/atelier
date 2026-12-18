// P1 regression (fruit-femur-flag): the 2.7.0 live canonical crossed ~1MB of
// `git log` walk output (962-piece boot migration) and the feed went totally
// blind — spawnSync's default 1 MiB maxBuffer killed the walk, logCommits'
// throw→catch path returned [] on every window size, and pull/push/health all
// starved while the store stayed healthy. The fix: a raised GIT_MAX_BUFFER
// plus a self-observing /v1/feed/health route. These tests reproduce the
// starvation shape (history big enough to blow the old cap) and pin the
// health contract.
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
let watches: WatchStore;
let service: AtelierService;
let server: Server;
let base: string;
let auth: Record<string, string>;
let seederAuth: Record<string, string>;

// 80 commits × 15KB ≈ 1.2MB of walk output — over the old 1 MiB cap, and
// small enough that the whole history fits inside the bounded health
// window (FEED_HEALTH_WALK_CAP = 100) so the sliding-window delta tests hold.
const SEED_COMMITS = 80;
const FILLER = "x".repeat(15_000); // walk output ≈ 3MB — decisively over the old 1 MiB cap

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "atelier-feed-starve-"));
  const bareDir = path.join(tmp, "canonical.git");
  const workTree = path.join(tmp, "worktree");
  execSync(`git init -q --bare ${bareDir}`);
  execSync(`git clone -q ${bareDir} ${workTree}`);
  execSync(
    `git -C ${workTree} config user.email seed@test && git -C ${workTree} config user.name seeder`,
  );
  execSync(`mkdir -p ${workTree}/work ${workTree}/teams`);
  for (let i = 0; i < SEED_COMMITS; i++) {
    const msgFile = path.join(tmp, `msg-${i}.txt`);
    fs.writeFileSync(
      msgFile,
      `seed ${i} summary\n${FILLER}\n\nActor: seeder\n`,
    );
    fs.writeFileSync(
      path.join(workTree, "work", `seed-${i}.md`),
      `---\nid: seed-${i}\nstatus: Open\nteam: atelier\ndue_date: 2099-12-31\n---\n# seed ${i}\n\n${FILLER}\n`,
    );
    execSync(
      `git -C ${workTree} add -A && git -C ${workTree} commit -qF ${msgFile}`,
    );
  }

  const store = new GitStore({ bareDir, workTree });
  store.writeUsersAllowlist(["builder", "seeder"]);
  // The seeds must reach the bare origin before boot: the inventory reads
  // the bare tip (the SoT), not unpushed worktree commits.
  execSync(`git -C ${workTree} push -q origin HEAD:main`);

  const authCfg = authConfigFromParts({
    users: ["builder", "seeder"],
    apiKeysRaw: "builder=builder-dev-key,seeder=seeder-dev-key",
    userRoditsRaw: "",
  });
  watches = new WatchStore(path.join(tmp, "watches"));
  service = new AtelierService(store, {
    requireBaseSha: true,
    auth: authCfg,
    idempotencyDir: path.join(tmp, "idempotency"),
    watches,
  });
  service.ensureWorkflowMirror("atelier", "");

  const { FeedCommitWaiters } = await import("../src/feed/waiters.js");
  const feedWaiters = new FeedCommitWaiters();
  store.onCommit = () => feedWaiters.notify();
  const app = createApp(service, authCfg, { watches, feedWaiters });
  await new Promise<void>((resolve) => {
    server = app.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address() as AddressInfo;
  base = `http://127.0.0.1:${addr.port}`;
  auth = { authorization: "Bearer builder-dev-key" };
  seederAuth = { authorization: "Bearer seeder-dev-key" };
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
    headers: { "content-type": "application/json", ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json };
}

test("logCommits full walk survives multi-MB history (maxBuffer fix)", async () => {
  const store = new GitStore({
    bareDir: path.join(tmp, "canonical.git"),
    workTree: path.join(tmp, "worktree"),
  });
  const entries = store.logCommits({ maxCommits: 5000 });
  assert.ok(entries.length >= SEED_COMMITS, `walk returned ${entries.length}`);
  assert.ok(
    entries.every((e) => e.changes.length > 0),
    "every walked commit carries its name-status changes",
  );
});

test("feed bootstrap returns events on a multi-MB history", async () => {
  // The seeder authored every seeded commit — scope=mine relevance rides
  // pathsTouchedByActor, which itself does the full walk being tested.
  const f = await api("GET", "/v1/feed?limit=50", undefined, seederAuth);
  assert.equal(f.status, 200);
  const real = (f.json.events ?? []).filter(
    (e: { derived?: boolean }) => !e.derived,
  );
  assert.ok(
    real.length > 0,
    `bootstrap must surface real events, not only derived — got: ${JSON.stringify(
      {
        tip: f.json.tip,
        next: f.json.next,
        rewind: f.json.rewind,
        n: f.json.events?.length,
        types: f.json.events?.map((e: { type: string }) => e.type).slice(0, 8),
      },
    )}`,
  );
});

test("feed since a pre-seed cursor still surfaces a live create (no starvation)", async () => {
  const t0 = (await api("GET", "/v1/tip")).json.sha as string;
  const created = await api("POST", "/v1/work", {
    beneficiary: "builder",
    team: "atelier",
    summary: "[infra] starvation regression fixture",
    success_criteria: "create surfaces on the feed after a multi-MB walk",
    base_sha: t0,
  });
  assert.equal(created.status, 201);
  const f = await api(
    "GET",
    `/v1/feed?since=${encodeURIComponent(t0)}&limit=10`,
  );
  assert.equal(f.status, 200);
  const events = (f.json.events ?? []).filter(
    (e: { derived?: boolean }) => !e.derived,
  );
  assert.ok(
    events.some(
      (e: { type: string; piece: string }) =>
        e.type === "create" && e.piece === created.json.piece.id,
    ),
    `create missing from since-read: ${JSON.stringify(events.map((e: { type: string }) => e.type))}`,
  );
});

test("/v1/feed/health: doc_changes == events_projected, walk healthy", async () => {
  const h = await api("GET", "/v1/feed/health");
  assert.equal(h.status, 200);
  assert.equal(h.json.healthy, true, JSON.stringify(h.json));
  assert.ok(h.json.walk_commits > 0, "walk must see commits");
  assert.ok(h.json.doc_changes > 0, "history holds doc changes");
  assert.equal(h.json.doc_changes, h.json.events_projected);
});

test("/v1/feed/health: after a live mutation the new event is counted", async () => {
  const before = await api("GET", "/v1/feed/health");
  const t0 = (await api("GET", "/v1/tip")).json.sha as string;
  const created = await api("POST", "/v1/work", {
    beneficiary: "builder",
    team: "atelier",
    summary: "[infra] health-count fixture",
    success_criteria: "health counts the create",
    base_sha: t0,
  });
  assert.equal(created.status, 201);
  const afterHealth = await api("GET", "/v1/feed/health");
  assert.equal(afterHealth.json.healthy, true);
  assert.equal(
    afterHealth.json.doc_changes,
    before.json.doc_changes + 1,
    "the create's doc change must be seen by both sides of the health equality",
  );
  assert.equal(afterHealth.json.events_projected, afterHealth.json.doc_changes);
});
