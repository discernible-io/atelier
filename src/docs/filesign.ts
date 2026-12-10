/**
 * identyclaw.filesign.v1 — actor digital signatures bound to commits.
 *
 * Optional per-mutation attestation for federated (Passport/RODiT) actors:
 * the agent signs the canonical mutation request with its Ed25519 RODiT key
 * (same key material as login, via @rodit/sign-file) and sends the detached
 * package; the gate verifies it BEFORE committing and embeds it as a
 * `Filesign:` commit trailer. Any user — passport holder or not — can
 * verify any signature afterwards (offline-first via @rodit/verify-signature;
 * the optional NEAR RPC layer binds the signer key to the on-chain RODiT).
 *
 * Binding semantics of one package:
 * - envelope.roditId  — the signing actor's Passport token id
 * - envelope.addressee — "atelier:<base_sha>" (CAS binding; verified against
 *   the base_sha the mutation was applied on)
 * - envelope.hash      — sha256 of the JCS-canonicalized request
 *   (op + id + base_sha + fields) — the exact change the actor approved
 * - envelope.timestamp / noncetsHex / issuer — filesign.v1 freshness+issuer
 *
 * What offline verification proves: the holder of `package.publicKey` signed
 * exactly this envelope, and the hash matches. What it does NOT prove
 * offline: that publicKey belongs to roditId on-chain — any verifier can
 * close that with verify-signature's NEAR RPC mode; the gate checks
 * roditId against its own ATELIER_USER_RODITS mapping at acceptance time.
 */
import { createHash } from "node:crypto";
import { createRequire as createRequireModule } from "node:module";
import { GateError } from "../types.js";

const require = createRequireModule(import.meta.url);

type Json = Record<string, unknown>;

type SignatureReport = {
  ok: boolean;
  verified: boolean;
  who?: string | null;
  claimType?: string | null;
  reasons?: string[];
  [key: string]: unknown;
};

type VerifyPackageFn = (args: {
  package: unknown;
  hash?: string | null;
  expectedAddressee?: string | null;
}) => SignatureReport;

type FilesignModule = {
  verifyPackage: VerifyPackageFn;
  canonicalize: (value: unknown) => string;
};

let cached: FilesignModule | undefined;

function filesignModule(): FilesignModule {
  if (!cached) cached = require("@rodit/verify-signature") as FilesignModule;
  return cached;
}

export type FilesignPackage = {
  envelope: Json;
  agentSig: string;
  publicKey: string;
};

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** JCS (RFC 8785) canonicalization, via the package's own implementation. */
export function canonicalizeJson(value: unknown): string {
  return filesignModule().canonicalize(value);
}

export const FILESIGN_ADDRESSEE_PREFIX = "atelier:";

/**
 * The canonical request string an actor signs: op + the received body minus
 * the filesign field itself. Both sides compute it from the same bytes, so
 * JCS absorbs key-order/whitespace differences.
 */
export function canonicalRequest(op: string, body: Json): string {
  const { filesign: _omit, ...rest } = body;
  return canonicalizeJson({ op, ...rest });
}

/** Trailer line for the commit message: package + the signed request string. */
export function filesignTrailerLine(
  pkg: FilesignPackage,
  request: string,
): string {
  const payload = JSON.stringify({ ...pkg, request }, null, 0);
  return `Filesign: ${Buffer.from(payload, "utf8")
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "")}`;
}

export type FilesignTrailerPackage = FilesignPackage & { request?: string };

/** Decode a `Filesign:` trailer value back into the package (+ request). */
export function parseFilesignTrailerValue(
  value: string,
): FilesignTrailerPackage | null {
  try {
    const s = value.replace(/-/g, "+").replace(/_/g, "/");
    const pad = s.length % 4 === 0 ? "" : "=".repeat(4 - (s.length % 4));
    const pkg = JSON.parse(
      Buffer.from(s + pad, "base64").toString("utf8"),
    ) as FilesignTrailerPackage;
    if (!pkg || typeof pkg !== "object" || !pkg.envelope || !pkg.agentSig) {
      return null;
    }
    return pkg;
  } catch {
    return null;
  }
}

/** Extract the trailer value from a full commit message (last one wins). */
export function filesignFromCommitMessage(
  message: string,
): { value: string; pkg: FilesignTrailerPackage } | null {
  const lines = message.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = /^Filesign: (\S+)$/.exec(lines[i]);
    if (m) {
      const pkg = parseFilesignTrailerValue(m[1]);
      return pkg ? { value: m[1], pkg } : null;
    }
  }
  return null;
}

/** Accept the package as an object or a base64url/JSON string. */
export function normalizeFilesignInput(raw: unknown): FilesignPackage {
  if (raw && typeof raw === "object") return raw as FilesignPackage;
  if (typeof raw === "string") {
    const parsed = parseFilesignTrailerValue(raw.trim());
    if (parsed) return parsed;
    try {
      const obj = JSON.parse(raw) as FilesignPackage;
      if (obj && typeof obj === "object" && obj.envelope && obj.agentSig) {
        return obj;
      }
    } catch {
      /* fall through */
    }
  }
  throw new GateError(
    "invalid_signature",
    "filesign must be an identyclaw.filesign.v1 package (object or base64url/JSON string)",
    400,
  );
}

export function claimTypeOf(pkg: FilesignPackage): string | undefined {
  const claim = (pkg.envelope as Record<string, unknown>).claim;
  if (claim && typeof claim === "object") {
    const t = String((claim as Record<string, unknown>).type ?? "");
    return t || undefined;
  }
  return undefined;
}

export function whoOf(pkg: FilesignPackage): string | null {
  return (
    String((pkg.envelope as Record<string, unknown>).roditId ?? "") || null
  );
}

/**
 * Verify a trailer package pulled from history: the signature must hold
 * over the JCS envelope and the stored request must hash to envelope.hash.
 * Offline — anyone can run this.
 */
export function verifyStoredPackage(
  pkg: FilesignTrailerPackage,
): SignatureReport {
  if (!pkg.request) {
    return {
      ok: false,
      verified: false,
      reasons: ["no signed request in trailer"],
    };
  }
  return filesignModule().verifyPackage({
    package: {
      envelope: pkg.envelope,
      agentSig: pkg.agentSig,
      publicKey: pkg.publicKey,
    },
    hash: sha256Hex(pkg.request),
  });
}

/**
 * Gate-side acceptance check for one signed mutation. Throws GateError
 * ("invalid_signature") on any failure — with the gate's canonical request
 * + hash in error.details so clients can diff instantly; returns the
 * verify report.
 */
export function verifyActorFilesign(args: {
  pkg: FilesignPackage;
  /** JCS canonical request string the actor claims to have signed. */
  canonicalRequest: string;
  /** The base_sha the mutation is applied on (CAS binding). */
  baseSha: string;
  /** The actor's mapped Passport token id ("" when actor has none). */
  actorRoditId: string;
}): SignatureReport {
  const { pkg, canonicalRequest: req, baseSha, actorRoditId } = args;
  const details = (): Record<string, unknown> => ({
    canonical_request: req,
    hash: sha256Hex(req),
    expected_addressee: `${FILESIGN_ADDRESSEE_PREFIX}${baseSha || ""}`,
  });
  const envelope = pkg.envelope as Record<string, unknown>;
  if (!actorRoditId) {
    throw new GateError(
      "invalid_signature",
      "filesign requires federated (Passport/RODiT) login; API-key actors cannot sign",
      400,
      details(),
    );
  }
  const roditId = String(envelope.roditId ?? "").toLowerCase();
  if (roditId !== actorRoditId.toLowerCase()) {
    throw new GateError(
      "invalid_signature",
      `envelope.roditId ${JSON.stringify(roditId)} is not the authenticated actor's token id`,
      400,
      details(),
    );
  }
  const expectedAddressee = `${FILESIGN_ADDRESSEE_PREFIX}${baseSha || ""}`;
  if (String(envelope.addressee ?? "").trim() !== expectedAddressee) {
    throw new GateError(
      "invalid_signature",
      `envelope.addressee must be ${JSON.stringify(expectedAddressee)} (CAS binding)`,
      400,
      details(),
    );
  }
  const report = filesignModule().verifyPackage({
    package: pkg,
    hash: sha256Hex(req),
    expectedAddressee,
  });
  if (!report.ok || !report.verified) {
    throw new GateError(
      "invalid_signature",
      `filesign verification failed: ${(report.reasons || []).join("; ") || "unknown"}`,
      400,
      details(),
    );
  }
  return report;
}
