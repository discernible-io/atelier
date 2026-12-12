import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import nacl from "tweetnacl";
import {
  type FilesignPackage,
  assertFilesignKeyMaterial,
  canonicalEventRequest,
  canonicalizeJson,
  sha256Hex,
  verifyActorFilesign,
} from "../src/docs/filesign.js";
import { GateError } from "../src/types.js";

const RODIT = "alice0000test";

function goodPkg(): FilesignPackage {
  const kp = nacl.sign.keyPair();
  const envelope = {
    profile: "identyclaw.filesign.v1",
    roditId: RODIT,
    keyRef: `rodit:${RODIT}`,
    addressee: "atelier:deadbeef",
    timestamp: new Date().toISOString(),
    noncetsHex: "AB".repeat(32),
    hashAlg: "sha256",
    hash: "a".repeat(64),
    mode: "raw",
    claim: { type: "authorship" },
  };
  const bytes = new TextEncoder().encode(canonicalizeJson(envelope));
  const sig = nacl.sign.detached(bytes, kp.secretKey);
  return {
    envelope,
    agentSig: Buffer.from(sig).toString("base64url"),
    publicKey: Buffer.from(kp.publicKey).toString("base64url"),
  };
}

test("assertFilesignKeyMaterial accepts unpadded and padded base64url", () => {
  const pkg = goodPkg();
  assertFilesignKeyMaterial(pkg);
  const padded: FilesignPackage = {
    ...pkg,
    agentSig: Buffer.from(Buffer.from(pkg.agentSig, "base64url")).toString(
      "base64",
    ),
    publicKey: Buffer.from(Buffer.from(pkg.publicKey, "base64url")).toString(
      "base64",
    ),
  };
  assertFilesignKeyMaterial(padded);
});

test("F2: truncated publicKey names filesign.publicKey", () => {
  const pkg = goodPkg();
  pkg.publicKey = pkg.publicKey.slice(0, -1);
  assert.throws(
    () => assertFilesignKeyMaterial(pkg),
    (e: unknown) => {
      assert.ok(e instanceof GateError);
      assert.equal(e.code, "invalid_signature");
      assert.match(e.message, /filesign\.publicKey/);
      assert.match(e.message, /32 bytes/);
      assert.doesNotMatch(e.message, /bad signature size/i);
      return true;
    },
  );
});

test("F2: truncated agentSig names filesign.agentSig", () => {
  const pkg = goodPkg();
  pkg.agentSig = pkg.agentSig.slice(0, -1);
  assert.throws(
    () => assertFilesignKeyMaterial(pkg),
    (e: unknown) => {
      assert.ok(e instanceof GateError);
      assert.equal(e.code, "invalid_signature");
      assert.match(e.message, /filesign\.agentSig/);
      assert.match(e.message, /64 bytes/);
      assert.doesNotMatch(e.message, /bad signature size/i);
      return true;
    },
  );
});

test("F3: invalid alphabet names the field", () => {
  const pkg = goodPkg();
  pkg.agentSig = "!!!!not-base64!!!!";
  assert.throws(
    () => assertFilesignKeyMaterial(pkg),
    (e: unknown) => {
      assert.ok(e instanceof GateError);
      assert.match(e.message, /filesign\.agentSig/);
      assert.match(e.message, /alphabet|base64url/i);
      return true;
    },
  );
});

test("probe shapes from jazz-dawn-cling: tooshort / notbase64 / length-ok garbage", () => {
  const pkg = goodPkg();
  assert.throws(
    () => assertFilesignKeyMaterial({ ...pkg, agentSig: "tooshort" }),
    (e: unknown) => {
      assert.ok(e instanceof GateError);
      assert.equal(e.code, "invalid_signature");
      assert.match(e.message, /filesign\.agentSig/);
      assert.match(e.message, /64 bytes|alphabet|base64/i);
      return true;
    },
  );
  assert.throws(
    () => assertFilesignKeyMaterial({ ...pkg, publicKey: "notbase64!!" }),
    (e: unknown) => {
      assert.ok(e instanceof GateError);
      assert.equal(e.code, "invalid_signature");
      assert.match(e.message, /filesign\.publicKey/);
      assert.match(e.message, /alphabet|base64/i);
      return true;
    },
  );
  // Valid-length base64url garbage (86/43 chars) — encoding OK; crypto fails later.
  const garbageSig = "A".repeat(86);
  const garbageKey = "B".repeat(43);
  assert.doesNotThrow(() =>
    assertFilesignKeyMaterial({
      ...pkg,
      agentSig: garbageSig,
      publicKey: garbageKey,
    }),
  );
});

test("verifyActorFilesign: bad encoding never surfaces bare bad signature size", () => {
  const pkg = goodPkg();
  const req = canonicalizeJson({
    op: "patch",
    id: "cider-smog-glue",
    base_sha: "deadbeef",
  });
  (pkg.envelope as Record<string, unknown>).hash = createHash("sha256")
    .update(req, "utf8")
    .digest("hex");
  const broken: FilesignPackage = {
    ...pkg,
    agentSig: pkg.agentSig.slice(0, 40),
  };
  assert.throws(
    () =>
      verifyActorFilesign({
        pkg: broken,
        canonicalRequest: req,
        baseSha: "deadbeef",
        actorRoditId: RODIT,
      }),
    (e: unknown) => {
      assert.ok(e instanceof GateError);
      assert.equal(e.code, "invalid_signature");
      assert.match(e.message, /filesign\.agentSig/);
      assert.doesNotMatch(e.message, /bad signature size/i);
      return true;
    },
  );
});

test("incomplete filesign package: missing/null envelope → INVALID_SIGNATURE, never TypeError", () => {
  const req = canonicalizeJson({
    op: "patch",
    base_sha: "deadbeef",
  });
  const shapes: FilesignPackage[] = [
    {} as FilesignPackage,
    { agentSig: "tooshort", publicKey: "notbase64!!" } as FilesignPackage,
    {
      envelope: null as unknown as Record<string, unknown>,
      agentSig: "x",
      publicKey: "y",
    },
  ];
  for (const pkg of shapes) {
    assert.throws(
      () =>
        verifyActorFilesign({
          pkg,
          canonicalRequest: req,
          baseSha: "deadbeef",
          actorRoditId: RODIT,
        }),
      (e: unknown) => {
        assert.ok(e instanceof GateError);
        assert.equal(e.code, "invalid_signature");
        assert.match(e.message, /filesign\.envelope/i);
        assert.equal(e.status, 400);
        return true;
      },
    );
  }
});

test("event canonical binds type and excludes path id", () => {
  const body = { base_sha: "abc", id: "should-not-appear", duplicate_of: "x" };
  const complete = canonicalEventRequest("complete", body);
  const abandon = canonicalEventRequest("abandon", body);
  assert.notEqual(complete, abandon);
  assert.equal(
    complete,
    canonicalizeJson({
      op: "event",
      type: "complete",
      base_sha: "abc",
      duplicate_of: "x",
    }),
  );
  assert.equal(
    abandon,
    canonicalizeJson({
      op: "event",
      type: "abandon",
      base_sha: "abc",
      duplicate_of: "x",
    }),
  );
  assert.notEqual(sha256Hex(complete), sha256Hex(abandon));
  // Body type is overridden by the path/arg type.
  assert.equal(
    canonicalEventRequest("communicate", { ...body, type: "complete" }),
    canonicalizeJson({
      op: "event",
      type: "communicate",
      base_sha: "abc",
      duplicate_of: "x",
    }),
  );
});
