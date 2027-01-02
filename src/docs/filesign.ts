/**
 * identyclaw.filesign.v1 — actor digital signatures bound to commits.
 *
 * Optional per-mutation attestation for federated (Passport/RODiT) actors:
 * the agent binds a filesign package to the mutation with its Ed25519 RODiT
 * key (same key material as login, via @rodit/sign-file) and sends the
 * detached package; the gate verifies it BEFORE committing and embeds it as a
 * `Filesign:` commit trailer. Any user — passport holder or not — can
 * verify any signature afterwards (offline-first via @rodit/verify-signature;
 * the optional NEAR RPC layer binds the signer key to the on-chain RODiT).
 *
 * Binding semantics of one package:
 * - envelope.roditId  — the signing actor's Passport token id
 * - envelope.addressee — "atelier:<base_sha>" (CAS binding; verified against
 *   the base_sha the mutation was applied on)
 * - envelope.hash      — sha256 of the JCS-canonicalized request
 *   (op + body fields; PATCH excludes path id) — content binding only
 * - agentSig           — Ed25519 over the JCS envelope bytes (signEnvelope);
 *   NOT over the canonical request or its hash
 * - envelope.timestamp / noncetsHex / issuer — filesign.v1 freshness+issuer
 *
 * What offline verification proves: the holder of `package.publicKey` signed
 * exactly this envelope, and the hash matches those request bytes. What it
 * does NOT prove: observation of an underlying off-gate event; offline also
 * does not prove publicKey belongs to roditId on-chain — any verifier can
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

/**
 * Stored trailer package as returned on read surfaces. `request` is the
 * JCS canonical mutation the gate wrote beside the signed package.
 * Extra stored fields are kept; encoding is not rewritten.
 */
export type FilesignReadPackage = FilesignPackage & {
  request?: string;
  [key: string]: unknown;
};

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** JCS (RFC 8785) canonicalization, via the package's own implementation. */
export function canonicalizeJson(value: unknown): string {
  return filesignModule().canonicalize(value);
}

const FILESIGN_ADDRESSEE_PREFIX = "atelier:";

/**
 * The canonical request string an actor signs: op + the received body minus
 * the filesign field itself. Both sides compute it from the same bytes, so
 * JCS absorbs key-order/whitespace differences.
 */
export function canonicalRequest(op: string, body: Json): string {
  const { filesign: _omit, ...rest } = body;
  return canonicalizeJson({ op, ...rest });
}

/**
 * Event route canonical: path `type` is signed (binds the transition);
 * path `id` is not (PATCH-style — id lives only in the URL / tool arg).
 * HTTP injects `:type` from the path; MCP / dry-run must pass `type` in body.
 */
export function canonicalEventRequest(type: string, body: Json): string {
  const { id: _id, ...rest } = body;
  return canonicalRequest("event", { ...rest, type });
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

type FilesignTrailerPackage = FilesignPackage & { request?: string };

/** Decode a `Filesign:` trailer value back into the package (+ request). */
function parseFilesignTrailerValue(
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

export function claimStatementOf(pkg: FilesignPackage): string | undefined {
  const claim = (pkg.envelope as Record<string, unknown>).claim;
  if (claim && typeof claim === "object") {
    const s = String((claim as Record<string, unknown>).statement ?? "");
    return s || undefined;
  }
  return undefined;
}

/** True when the commit message carries a `Filesign:` trailer line. */
export function commitHasFilesignTrailer(message: string): boolean {
  return /(?:^|\n)Filesign: \S+/.test(message);
}

export type CommitSignatureFields = {
  attested: boolean;
  who?: string | null;
  claimType?: string | null;
  claimStatement?: string | null;
  verified?: boolean;
  reasons?: string[];
  /** Stored identyclaw.filesign.v1 trailer package (signed, parseable rows). */
  filesign?: FilesignReadPackage;
};

/**
 * Copy the stored Filesign trailer for independent verification.
 * Returns undefined when the commit is unsigned or the trailer cannot
 * be parsed. Does not re-sign, re-canonicalize, or rewrite encoding.
 */
export function storedFilesignFromMessage(
  message: string,
): FilesignReadPackage | undefined {
  const signed = filesignFromCommitMessage(message);
  if (!signed) return undefined;
  return { ...(signed.pkg as FilesignReadPackage) };
}

/**
 * Read-side signature projection for one commit message. Unsigned commits
 * are `{ attested: false }`. Signed commits carry who / claim / verify
 * plus the stored `filesign` package so a client can copy it and verify
 * independently. History and piece reads share this projection.
 */
export function signatureFieldsFromMessage(
  message: string,
): CommitSignatureFields {
  if (!commitHasFilesignTrailer(message)) return { attested: false };
  const signed = filesignFromCommitMessage(message);
  if (!signed) {
    return {
      attested: true,
      verified: false,
      reasons: ["filesign trailer could not be parsed"],
    };
  }
  const report = verifyStoredPackage(signed.pkg);
  const claimType = claimTypeOf(signed.pkg);
  const claimStatement = claimStatementOf(signed.pkg);
  const filesign = storedFilesignFromMessage(message);
  return {
    attested: true,
    who: whoOf(signed.pkg),
    claimType: claimType ?? null,
    ...(claimStatement ? { claimStatement } : {}),
    verified: report.ok && report.verified,
    reasons: report.reasons ?? [],
    ...(filesign ? { filesign } : {}),
  };
}

/**
 * Strict claim↔mutation map (2.5.0, intent-in-signatures): a signed mutation
 * must carry an envelope.claim, and its type must fit what the mutation MEANS
 * — permissive SETS per mutation so legitimate flows don't break. `receipt`
 * is not a mutation intent (it belongs to off-gate deliveries). Unknown ops
 * fall back to presence-only so new routes never strand signed callers.
 */
const MUTATION_CLAIM_SETS: Record<string, readonly string[]> = {
  create_work: ["authorship", "witness"],
  create_team: ["authorship", "witness"],
  claim: ["authorship", "witness"],
  patch: ["authorship", "witness"],
  // A bundle signs the scripted ops as a whole — per-op intent is not
  // expressible in one package, so transact accepts any mutation intent
  // except receipt.
  transact: ["authorship", "witness", "declaration", "approval"],
  repair: ["authorship", "witness", "declaration"],
};

const EVENT_CLAIM_SETS: Record<string, readonly string[]> = {
  success: ["declaration", "approval", "witness"],
  complete: ["declaration", "approval", "witness"],
  communicate: ["declaration", "approval", "witness"],
  abandon: ["declaration", "witness"],
  duplicate: ["declaration", "witness"],
  unsatisfactory: ["declaration", "witness"],
};

/** Read envelope.claim without assuming it is present. */
function claimOf(pkg: FilesignPackage): { type: string } | null {
  const claim = (pkg.envelope as Record<string, unknown>).claim;
  if (!claim || typeof claim !== "object") return null;
  const type = String((claim as Record<string, unknown>).type ?? "").trim();
  return type ? { type: type.toLowerCase() } : null;
}

/**
 * Enforce the strict claim map on a VERIFIED package. Throws
 * INVALID_SIGNATURE naming the field and the expected set — teaching errors
 * (sweat-foyer-value F2/F3 style), never bare rejections.
 */
export function assertClaimMatchesMutation(
  pkg: FilesignPackage,
  op: string,
  eventType?: string,
): void {
  const claim = claimOf(pkg);
  if (!claim) {
    throw new GateError(
      "invalid_signature",
      "filesign.envelope.claim is required — a signed mutation must state its INTENT (claim.type: authorship|witness|declaration|approval|receipt + claim.statement), not just prove byte authorship (2.5.0)",
      400,
    );
  }
  const sets =
    op === "event"
      ? eventType
        ? EVENT_CLAIM_SETS[eventType]
        : undefined
      : MUTATION_CLAIM_SETS[op];
  if (!sets) return; // unknown op/eventType: presence-only (fail-open on type)
  if (!sets.includes(claim.type)) {
    throw new GateError(
      "invalid_signature",
      `filesign.envelope.claim.type ${JSON.stringify(claim.type)} does not fit this mutation — expected one of [${sets.join(", ")}] for op ${op}${eventType ? ` (${eventType})` : ""} (2.5.0 strict claim map)`,
      400,
    );
  }
}

export function whoOf(pkg: FilesignPackage): string | null {
  return (
    String((pkg.envelope as Record<string, unknown>).roditId ?? "") || null
  );
}

/** Ed25519 detached signature = 64 bytes; public key = 32 bytes. */
const AGENT_SIG_BYTES = 64;
const PUBLIC_KEY_BYTES = 32;

/** base64url (preferred) or standard base64 alphabet, optional `=` padding. */
const FILESIGN_B64_RE = /^[A-Za-z0-9+/_-]+={0,2}$/;

/**
 * Decode filesign key material before tweetnacl. Names the failing field and
 * expected encoding/length so agents never see bare "bad signature size"
 * (sweat-foyer-value F2/F3).
 */
export function assertFilesignKeyMaterial(
  pkg: FilesignPackage,
  details?: () => Record<string, unknown>,
): void {
  decodeNamedB64("agentSig", pkg.agentSig, AGENT_SIG_BYTES, details);
  decodeNamedB64("publicKey", pkg.publicKey, PUBLIC_KEY_BYTES, details);
}

function decodeNamedB64(
  field: "agentSig" | "publicKey",
  raw: unknown,
  expectedBytes: number,
  details?: () => Record<string, unknown>,
): Uint8Array {
  const hint =
    field === "agentSig"
      ? "Ed25519 detached signature — 64 bytes → ~86 chars unpadded base64url (or 88 with = padding); use @rodit/sign-file output as-is"
      : "Ed25519 public key — 32 bytes → ~43 chars unpadded base64url (or 44 with = padding); use @rodit/sign-file output as-is";
  if (typeof raw !== "string" || !raw.trim()) {
    throw new GateError(
      "invalid_signature",
      `filesign.${field} must be a non-empty base64url string (${hint})`,
      400,
      details?.(),
    );
  }
  const text = raw.trim();
  if (!FILESIGN_B64_RE.test(text)) {
    throw new GateError(
      "invalid_signature",
      `filesign.${field} has invalid base64 alphabet (use base64url A-Za-z0-9-_ with optional = padding, or standard base64 +/; ${hint})`,
      400,
      details?.(),
    );
  }
  const normalized = text.replace(/-/g, "+").replace(/_/g, "/");
  const pad =
    normalized.length % 4 === 0 ? "" : "=".repeat(4 - (normalized.length % 4));
  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(Buffer.from(normalized + pad, "base64"));
  } catch {
    throw new GateError(
      "invalid_signature",
      `filesign.${field} is not valid base64url (${hint})`,
      400,
      details?.(),
    );
  }
  if (bytes.length !== expectedBytes) {
    throw new GateError(
      "invalid_signature",
      `filesign.${field} decoded to ${bytes.length} bytes, expected ${expectedBytes} (${hint})`,
      400,
      details?.(),
    );
  }
  return bytes;
}

/** Rewrite opaque tweetnacl / verify-signature reasons into field-named text. */
function teachFilesignReasons(reasons: string[] | undefined): string {
  const parts = (reasons || []).map((r) => {
    const s = String(r);
    if (/bad signature size/i.test(s)) {
      return "filesign.agentSig wrong size — need 64-byte Ed25519 detached signature as base64url (~86 chars unpadded); use @rodit/sign-file";
    }
    if (/bad public key size/i.test(s)) {
      return "filesign.publicKey wrong size — need 32-byte Ed25519 public key as base64url (~43 chars unpadded); use @rodit/sign-file";
    }
    return s;
  });
  return parts.join("; ") || "unknown";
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
  try {
    assertFilesignKeyMaterial(pkg);
  } catch (e) {
    if (e instanceof GateError) {
      return { ok: false, verified: false, reasons: [e.message] };
    }
    throw e;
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
  if (!actorRoditId) {
    throw new GateError(
      "invalid_signature",
      "filesign requires federated (Passport/RODiT) login; API-key actors cannot sign",
      400,
      details(),
    );
  }
  // Incomplete packages must 400 INVALID_SIGNATURE (never TypeError → 500).
  if (!pkg.envelope || typeof pkg.envelope !== "object") {
    throw new GateError(
      "invalid_signature",
      "filesign.envelope is required (object) — incomplete package cannot be verified",
      400,
      details(),
    );
  }
  const envelope = pkg.envelope as Record<string, unknown>;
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
  // F2/F3: name field + alphabet/length before tweetnacl's opaque errors.
  assertFilesignKeyMaterial(pkg, details);
  const report = filesignModule().verifyPackage({
    package: pkg,
    hash: sha256Hex(req),
    expectedAddressee,
  });
  if (!report.ok || !report.verified) {
    throw new GateError(
      "invalid_signature",
      `filesign verification failed: ${teachFilesignReasons(report.reasons)}`,
      400,
      details(),
    );
  }
  return report;
}
