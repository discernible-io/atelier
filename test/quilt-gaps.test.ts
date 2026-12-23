import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";
import { authConfigFromParts } from "../src/auth/users.js";
import { GitStore } from "../src/git/store.js";
import { createApp } from "../src/http/app.js";
import { assertCanAct } from "../src/policy/rules.js";
import { AtelierService } from "../src/service.js";
import type { AtelierPiece, Frontmatter } from "../src/types.js";
import { GateError } from "../src/types.js";

let tmpRoot = "";
let cleanupFn: (() => Promise<void>) | undefined;

function freshRoot() {
  if (!tmpRoot) tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "quilt-root-"));
}

afterEach(async () => {
  if (cleanupFn) await cleanupFn();
  cleanupFn = undefined;
  if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
  tmpRoot = "";
});

async function setup() {
  const tmp = fs.mkdtempSync(path.join(tmpRoot, "q-"));
  const store = new GitStore({
    bareDir: path.join(tmp, "canonical.git"),
    workTree: path.join(tmp, "worktree"),
  });
  store.initIfNeeded();
  const users = ["admin", "alice", "bob"];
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
  service.ensureWorkflowMirror("atelier", "");
  const app = createApp(service, auth);
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("no addr");
  const base = `http://127.0.0.1:${addr.port}`;
  const call = async (
    method: string,
    p: string,
    body?: unknown,
    actor = "alice",
  ) => {
    const res = await fetch(`${base}${p}`, {
      method,
      headers: {
        authorization: `Bearer ${actor}-dev-key`,
        "content-type": "application/json",
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, json: await res.json().catch(() => ({})) };
  };
  return {
    store,
    service,
    call,
    cleanup: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function pieceFm(partial: Partial<Frontmatter>): Frontmatter {
  return {
    id: "t1",
    kind: "team",
    status: "Open",
    close_reason: null,
    rodit_id: "alice",
    owner: "atelier",
    beneficiary: "atelier",
    team: "t1",
    due_date: "2099-12-31",
    time: null,
    scope: null,
    approved_by: null,
    inspired_by: null,
    duplicate_of: null,
    peer_card: false,
    events: [],
    ...partial,
  };
}

test("F1: team NOT_OWNER does not promise claim", () => {
  const doc: AtelierPiece = {
    path: "teams/t1.md",
    frontmatter: pieceFm({}),
    body: {
      summary: "s",
      successCriteria: "sc",
      notes: "",
      links: "- member: bob",
    },
  };
  assert.throws(
    () => assertCanAct("bob", doc, "edit"),
    (e: unknown) =>
      e instanceof GateError &&
      e.code === "not_owner" &&
      /not claimed/.test(e.message) &&
      !/claim it first/.test(e.message),
  );
});

test("F5/F3/F4/F2/F1/F7 quilt gap contract", async () => {
  freshRoot();
  const { store, service, call, cleanup } = await setup();
  cleanupFn = cleanup;

  const tip0 = (await call("GET", "/v1/tip")).json.sha as string;
  const team = await call("POST", "/v1/teams", {
    name: "quilt-team",
    beneficiary: "alice",
    summary: "team doc",
    success_criteria: "members can reseal",
    base_sha: tip0,
  });
  assert.equal(team.status, 201, JSON.stringify(team.json));
  const teamId = team.json.piece.id as string;

  const join = await call(
    "POST",
    `/v1/teams/${teamId}/join`,
    { base_sha: team.json.tip },
    "bob",
  );
  assert.equal(join.status, 200, JSON.stringify(join.json));

  const claimTeam = await call("POST", `/v1/work/${teamId}/claim`, {
    due_date: "2099-12-31",
    base_sha: join.json.tip,
  });
  assert.equal(claimTeam.status, 400);
  assert.match(String(claimTeam.json.error.message), /only work pieces/);

  const reopen = await call(
    "POST",
    `/v1/teams/${teamId}/events/unsatisfactory`,
    { base_sha: join.json.tip },
  );
  assert.equal(reopen.status, 200, JSON.stringify(reopen.json));

  const memberPatchOwner = await call(
    "PATCH",
    `/v1/work/${teamId}`,
    { owner: "bob", base_sha: reopen.json.tip },
    "bob",
  );
  assert.equal(memberPatchOwner.status, 403);

  const memberPatch = await call(
    "PATCH",
    `/v1/work/${teamId}`,
    { notes: "member filled notes", base_sha: reopen.json.tip },
    "bob",
  );
  assert.equal(memberPatch.status, 200, JSON.stringify(memberPatch.json));
  assert.equal(memberPatch.json.piece.notes, "member filled notes");

  const work = await call("POST", "/v1/work", {
    beneficiary: "alice",
    team: teamId,
    summary: "owned work",
    success_criteria: "owner closes",
    notes: "hello-stub",
    owner: "alice",
    due_date: "2099-12-31",
    base_sha: memberPatch.json.tip,
  });
  assert.equal(work.status, 201, JSON.stringify(work.json));
  const workId = work.json.piece.id as string;

  const memberCloseWork = await call(
    "POST",
    `/v1/work/${workId}/events/complete`,
    { base_sha: work.json.tip },
    "bob",
  );
  assert.equal(memberCloseWork.status, 403);

  const reseal = await call(
    "POST",
    `/v1/teams/${teamId}/events/complete`,
    { base_sha: work.json.tip },
    "bob",
  );
  assert.equal(reseal.status, 200, JSON.stringify(reseal.json));
  assert.equal(reseal.json.piece.close_reason, "Success");

  const listed = await call("GET", "/v1/pieces?kind=work&owner=alice");
  assert.equal(listed.status, 200);
  const row = (listed.json.pieces as Record<string, unknown>[]).find(
    (p) => p.id === workId,
  );
  assert.ok(row);
  assert.equal(row?.notes, undefined);
  assert.equal(row?.notes_bytes, Buffer.byteLength("hello-stub", "utf8"));
  assert.equal(
    row?.notes_sha256,
    createHash("sha256").update("hello-stub", "utf8").digest("hex"),
  );

  const fat = await call(
    "GET",
    "/v1/pieces?kind=work&include=notes&owner=alice",
  );
  const fatRow = (fat.json.pieces as Record<string, unknown>[]).find(
    (p) => p.id === workId,
  );
  assert.equal(fatRow?.notes, "hello-stub");

  const namePatch = await call("PATCH", `/v1/work/${workId}`, {
    name: "nope",
    base_sha: reseal.json.tip,
  });
  assert.equal(namePatch.status, 400);
  assert.equal(namePatch.json.error.code, "INVALID_FIELD");
  assert.match(String(namePatch.json.error.message), /summary/);

  for (const field of ["duplicate_of", "id", "acting_actor", "peer_card"]) {
    const bad = await call("PATCH", `/v1/work/${workId}`, {
      [field]: "x",
      base_sha: reseal.json.tip,
    });
    assert.equal(bad.status, 400, field);
    assert.equal(bad.json.error.code, "INVALID_FIELD", field);
  }

  const survivor = await call("POST", "/v1/work", {
    beneficiary: "alice",
    team: teamId,
    summary: "survivor",
    success_criteria: "keep",
    owner: "alice",
    due_date: "2099-12-31",
    base_sha: reseal.json.tip,
  });
  assert.equal(survivor.status, 201, JSON.stringify(survivor.json));
  const survivorId = survivor.json.piece.id as string;

  const dupTarget = await call("POST", "/v1/work", {
    beneficiary: "alice",
    team: teamId,
    summary: "dup me",
    success_criteria: "fold",
    owner: "alice",
    due_date: "2099-12-31",
    base_sha: survivor.json.tip,
  });
  assert.equal(dupTarget.status, 201, JSON.stringify(dupTarget.json));
  const dupId = dupTarget.json.piece.id as string;
  const dupPath = path.join(store.workTree, "work", `${dupId}.md`);
  const raw = fs.readFileSync(dupPath, "utf8");
  assert.match(raw, /duplicate_of: null/);
  store.writeFiles(
    [
      {
        path: `work/${dupId}.md`,
        content: raw.replace(
          "duplicate_of: null",
          `duplicate_of: ${survivorId}`,
        ),
      },
    ],
    "plant duplicate_of field",
    "atelier",
  );

  const tipPlant = (await call("GET", "/v1/tip")).json.sha as string;
  const dupEvent = await call("POST", `/v1/work/${dupId}/events/duplicate`, {
    base_sha: tipPlant,
  });
  assert.equal(dupEvent.status, 200, JSON.stringify(dupEvent.json));
  assert.equal(dupEvent.json.piece.duplicate_of, survivorId);
  assert.equal(dupEvent.json.piece.close_reason, "Duplicated");

  const forbidden = await call(
    "POST",
    "/v1/ops/repair",
    {
      id: workId,
      action: "repoint",
      team: "atelier",
      reason: "not an operator",
      base_sha: dupEvent.json.tip,
    },
    "bob",
  );
  assert.equal(forbidden.status, 403);
  assert.equal(forbidden.json.error.code, "FORBIDDEN");

  const teamFile = path.join(store.workTree, "teams", `${teamId}.md`);
  fs.unlinkSync(teamFile);
  const tomb = store.reconcile();
  assert.ok(tomb.tombstoned.includes(`teams/${teamId}.md`));
  const missing = await call("GET", `/v1/pieces/${teamId}`);
  assert.equal(missing.status, 404);

  const tipGone = (await call("GET", "/v1/tip")).json.sha as string;
  const restored = await call(
    "POST",
    "/v1/ops/repair",
    {
      id: teamId,
      action: "restore_team",
      reason: "revive ghost team for dangling work refs",
      base_sha: tipGone,
    },
    "admin",
  );
  assert.equal(restored.status, 200, JSON.stringify(restored.json));
  assert.equal(restored.json.piece.id, teamId);
  assert.equal(restored.json.piece.kind, "team");

  const liveTeam = await call("GET", `/v1/pieces/${teamId}`);
  assert.equal(liveTeam.status, 200);

  const ownerToAtelier = await call("PATCH", `/v1/work/${teamId}`, {
    owner: "atelier",
    base_sha: restored.json.tip,
  });
  // Team may be Closed/Success after member reseal; owner patch still allowed.
  assert.equal(ownerToAtelier.status, 200, JSON.stringify(ownerToAtelier.json));

  const nonOwnerTeamPatch = await call(
    "PATCH",
    `/v1/work/${teamId}`,
    { due_date: "2099-11-11", base_sha: ownerToAtelier.json.tip },
    "bob",
  );
  assert.equal(nonOwnerTeamPatch.status, 403);
  assert.match(String(nonOwnerTeamPatch.json.error.message), /not claimed/);

  const reassigned = await call(
    "POST",
    "/v1/ops/repair",
    {
      id: teamId,
      action: "reassign_team_owner",
      owner: "alice",
      reason: "team owner atelier cannot log in",
      base_sha: ownerToAtelier.json.tip,
    },
    "admin",
  );
  assert.equal(reassigned.status, 200, JSON.stringify(reassigned.json));
  assert.equal(reassigned.json.piece.owner, "alice");

  const abandoned = await call("POST", `/v1/work/${workId}/events/abandon`, {
    base_sha: reassigned.json.tip,
  });
  assert.equal(abandoned.status, 200, JSON.stringify(abandoned.json));

  const ghostWorkTeam = await call("PATCH", `/v1/work/${workId}`, {
    team: teamId,
    base_sha: abandoned.json.tip,
  });
  assert.equal(ghostWorkTeam.status, 200, JSON.stringify(ghostWorkTeam.json));

  const repoint = await call(
    "POST",
    "/v1/ops/repair",
    {
      id: workId,
      action: "repoint",
      team: "atelier",
      owner: "alice",
      reason: "move closed work onto a live team",
      base_sha: ghostWorkTeam.json.tip,
    },
    "admin",
  );
  assert.equal(repoint.status, 200, JSON.stringify(repoint.json));
  assert.equal(repoint.json.piece.team, "atelier");
  assert.equal(repoint.json.piece.owner, "alice");

  const still = service.get(workId);
  assert.equal(still.frontmatter.team, "atelier");
});
