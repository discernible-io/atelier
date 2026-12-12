import {
  createHash,
  randomBytes,
  scryptSync,
  timingSafeEqual,
} from "node:crypto";
import fs from "node:fs";
import type { AtelierConfig } from "../config.js";
import { GateError } from "../types.js";
import { peerRoditIdFromUser } from "./rodit-id.js";

export type HashedApiKey =
  | { kind: "sha256"; digest: string; actor: string }
  | {
      kind: "scrypt";
      n: number;
      r: number;
      p: number;
      salt: Buffer;
      hash: Buffer;
      actor: string;
    };

export type AuthConfig = {
  users: string[];
  /** tokenId → readable actor name */
  roditToActor: Map<string, string>;
  /** actor name → tokenId */
  actorToRodit: Map<string, string>;
  apiKeys: Map<string, string>;
  /** Stored digests / KDF records (legacy sha256: + kdf=scrypt$). */
  apiKeyHashes: HashedApiKey[];
  passport?: PassportConfig;
  roditAuthEnabled: boolean;
};

export type PassportConfig = {
  enabled: boolean;
  jwksUrl?: string;
  audience?: string;
  issuer?: string;
  actorClaim: string;
  dev: boolean;
  trustUnverified: boolean;
};

export type AuthResult = {
  actor: string;
  via: "api_key" | "passport" | "rodit";
  /** Federated peer tokenId when via=rodit */
  tokenId?: string;
};

/**
 * Allowlisted actor ids must not contain `-` — peer-card ids are
 * `{actor}-{word}-{word}` and a dashed actor name is ambiguous.
 */
export function assertValidActorName(
  actor: string,
  source = "ATELIER_USERS",
): void {
  if (!actor) {
    throw new Error(`${source}: empty actor name`);
  }
  if (actor.includes("-")) {
    throw new Error(
      `${source}: actor "${actor}" must not contain '-' (peer-card ids are {actor}-{word}-{word}; use letters/digits/_/. only)`,
    );
  }
}

export function assertValidActorNames(
  actors: Iterable<string>,
  source = "ATELIER_USERS",
): void {
  for (const actor of actors) assertValidActorName(actor, source);
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function safeEqualHex(a: string, b: string): boolean {
  try {
    const ba = Buffer.from(a, "hex");
    const bb = Buffer.from(b, "hex");
    if (ba.length !== bb.length) return false;
    return timingSafeEqual(ba, bb);
  } catch {
    return false;
  }
}

function parseScryptRecord(raw: string, actor: string): HashedApiKey | null {
  // kdf=scrypt$N=<n>$r=<r>$p=<p>$<saltB64>$<hashB64>
  const m = /^kdf=scrypt\$N=(\d+)\$r=(\d+)\$p=(\d+)\$([^$]+)\$([^$]+)$/.exec(
    raw,
  );
  if (!m) return null;
  try {
    return {
      kind: "scrypt",
      n: Number(m[1]),
      r: Number(m[2]),
      p: Number(m[3]),
      salt: Buffer.from(m[4], "base64url"),
      hash: Buffer.from(m[5], "base64url"),
      actor,
    };
  } catch {
    return null;
  }
}

function parseKeyPairs(raw: string): {
  plaintext: Map<string, string>;
  hashes: HashedApiKey[];
} {
  const plaintext = new Map<string, string>();
  const hashes: HashedApiKey[] = [];
  for (const part of raw.split(/[,\n]/)) {
    const trimmed = part.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const actor = trimmed.slice(0, eq).trim();
    const key = trimmed.slice(eq + 1).trim();
    if (!actor || !key) continue;
    assertValidActorName(actor, "ATELIER_API_KEYS");
    if (key.startsWith("sha256:")) {
      hashes.push({
        kind: "sha256",
        digest: key.slice("sha256:".length).toLowerCase(),
        actor,
      });
      continue;
    }
    if (key.startsWith("kdf=scrypt$")) {
      const rec = parseScryptRecord(key, actor);
      if (rec) hashes.push(rec);
      continue;
    }
    plaintext.set(key, actor);
  }
  return { plaintext, hashes };
}

/** Parse `alice=AbCdEfGhIjKl,bob=XyZaBcDeFgHi` into bidirectional maps. */
export function parseUserRodits(raw: string): {
  roditToActor: Map<string, string>;
  actorToRodit: Map<string, string>;
} {
  const roditToActor = new Map<string, string>();
  const actorToRodit = new Map<string, string>();
  for (const part of raw.split(/[,\n]/)) {
    const trimmed = part.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const actor = trimmed.slice(0, eq).trim();
    const tokenId = trimmed.slice(eq + 1).trim();
    if (!actor || !tokenId) continue;
    assertValidActorName(actor, "ATELIER_USER_RODITS");
    actorToRodit.set(actor, tokenId);
    roditToActor.set(tokenId, actor);
  }
  return { roditToActor, actorToRodit };
}

/**
 * Map a federated peer tokenId to an atelier actor.
 * Prefer readable name from ATELIER_USER_RODITS; else allow bare tokenId in ATELIER_USERS.
 */
export function resolveRoditActor(
  cfg: AuthConfig,
  tokenId: string,
): string | undefined {
  if (!tokenId) return undefined;
  const mapped = cfg.roditToActor.get(tokenId);
  if (mapped) {
    if (!cfg.users.includes(mapped) && !cfg.users.includes(tokenId)) {
      return undefined;
    }
    return mapped;
  }
  if (cfg.users.includes(tokenId)) return tokenId;
  return undefined;
}

export function loadAuthFromConfig(cfg: AtelierConfig): AuthConfig {
  const users = cfg.users
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  assertValidActorNames(users, "ATELIER_USERS");

  let rawKeys = cfg.apiKeys;
  if (cfg.apiKeysFile && fs.existsSync(cfg.apiKeysFile)) {
    const fileBody = fs.readFileSync(cfg.apiKeysFile, "utf8");
    rawKeys = rawKeys ? `${rawKeys}\n${fileBody}` : fileBody;
  }

  const { plaintext, hashes } = parseKeyPairs(rawKeys);
  const { roditToActor, actorToRodit } = parseUserRodits(cfg.userRodits);

  return {
    users,
    roditToActor,
    actorToRodit,
    apiKeys: plaintext,
    apiKeyHashes: hashes,
    passport: {
      enabled: cfg.passport.enabled,
      jwksUrl: cfg.passport.jwksUrl,
      audience: cfg.passport.audience,
      issuer: cfg.passport.issuer,
      actorClaim: cfg.passport.actorClaim,
      dev: cfg.passport.dev,
      trustUnverified: cfg.passport.trustUnverified,
    },
    roditAuthEnabled: cfg.roditAuthEnabled,
  };
}

/** Build AuthConfig from raw pieces (tests / one-offs). */
export function authConfigFromParts(input: {
  users: string[];
  userRoditsRaw?: string;
  apiKeysRaw?: string;
  passport?: Partial<PassportConfig>;
  roditAuthEnabled?: boolean;
}): AuthConfig {
  assertValidActorNames(input.users, "ATELIER_USERS");
  const { plaintext, hashes } = parseKeyPairs(input.apiKeysRaw || "");
  const { roditToActor, actorToRodit } = parseUserRodits(
    input.userRoditsRaw || "",
  );
  return {
    users: input.users,
    roditToActor,
    actorToRodit,
    apiKeys: plaintext,
    apiKeyHashes: hashes,
    passport: {
      enabled: false,
      actorClaim: "actor_id",
      dev: false,
      trustUnverified: false,
      ...input.passport,
    },
    roditAuthEnabled: Boolean(input.roditAuthEnabled),
  };
}

function matchApiKey(cfg: AuthConfig, token: string): string | undefined {
  const direct = cfg.apiKeys.get(token);
  if (direct) return direct;
  const digest = sha256Hex(token);
  for (const rec of cfg.apiKeyHashes) {
    if (rec.kind === "sha256") {
      if (safeEqualHex(rec.digest, digest)) return rec.actor;
      continue;
    }
    try {
      const derived = scryptSync(token, rec.salt, rec.hash.length, {
        N: rec.n,
        r: rec.r,
        p: rec.p,
      });
      if (
        derived.length === rec.hash.length &&
        timingSafeEqual(derived, rec.hash)
      ) {
        return rec.actor;
      }
    } catch {
      /* ignore malformed / unsupported params */
    }
  }
  return undefined;
}

export function isKnownActor(
  cfg: AuthConfig | undefined,
  actor: string,
): boolean {
  if (!actor) return false;
  if (actor === "atelier") return true;
  if (!cfg) return true;
  return cfg.users.includes(actor);
}

export function assertKnownActor(cfg: AuthConfig, actor: string): void {
  if (!actor) return;
  if (isKnownActor(cfg, actor)) return;
  throw new GateError(
    "unknown_actor",
    `actor "${actor}" is not in ATELIER_USERS`,
    400,
  );
}

/**
 * Sync auth: API key → legacy passport stub.
 * Returns null when the token looks like a JWT and Rodit auth should try next.
 */
export function authenticateSync(
  cfg: AuthConfig,
  authorizationHeader: string | undefined,
): AuthResult | "try_rodit" | "try_passport" {
  if (!authorizationHeader?.startsWith("Bearer ")) {
    throw new GateError("unauthorized", "Bearer token required", 401);
  }
  const token = authorizationHeader.slice("Bearer ".length).trim();
  if (!token) throw new GateError("unauthorized", "empty token", 401);

  const actor = matchApiKey(cfg, token);
  if (actor) {
    if (!cfg.users.includes(actor)) {
      throw new GateError("forbidden", "actor not in ATELIER_USERS", 403);
    }
    return { actor, via: "api_key" };
  }

  const looksLikeJwt = token.split(".").length === 3;
  if (cfg.roditAuthEnabled && looksLikeJwt) {
    return "try_rodit";
  }

  if (cfg.passport?.enabled && looksLikeJwt) {
    return "try_passport";
  }

  throw new GateError("unauthorized", "invalid api key", 401);
}

/** Sync-only authenticate (API key). JWT paths need async middleware. */
export function authenticate(
  cfg: AuthConfig,
  authorizationHeader: string | undefined,
): AuthResult {
  const result = authenticateSync(cfg, authorizationHeader);
  if (result === "try_rodit" || result === "try_passport") {
    throw new GateError(
      "unauthorized",
      "JWT auth requires async authenticate middleware",
      401,
    );
  }
  return result;
}

/** Resolve atelier actor from a Rodit-validated JWT payload (`req.user`). */
export function actorFromRoditUser(
  cfg: AuthConfig,
  user: Record<string, unknown>,
): AuthResult {
  const tokenId = peerRoditIdFromUser(user);
  if (!tokenId) {
    throw new GateError(
      "unauthorized",
      "rodit token missing rodit_id / peer subject",
      401,
    );
  }
  const actor = resolveRoditActor(cfg, tokenId);
  if (!actor) {
    throw new GateError(
      "forbidden",
      "rodit identity not in ATELIER_USERS / ATELIER_USER_RODITS",
      403,
    );
  }
  return { actor, via: "rodit", tokenId };
}

/**
 * Passport JWT auth. When JWKS URL is configured, the signature is verified
 * with jose (never decode-only). `passport.dev` without JWKS remains a
 * local unsigned stub for fixtures only.
 */
export async function authenticatePassport(
  cfg: AuthConfig,
  token: string,
): Promise<AuthResult> {
  if (!cfg.passport?.enabled) {
    throw new GateError(
      "unauthorized",
      "Identyclaw Passport auth is disabled",
      401,
    );
  }

  let payload: Record<string, unknown>;

  if (cfg.passport.jwksUrl) {
    try {
      const { createRemoteJWKSet, jwtVerify } = await import("jose");
      const jwks = createRemoteJWKSet(new URL(cfg.passport.jwksUrl));
      const verified = await jwtVerify(token, jwks, {
        issuer: cfg.passport.issuer || undefined,
        audience: cfg.passport.audience || undefined,
      });
      payload = verified.payload as Record<string, unknown>;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      throw new GateError(
        "unauthorized",
        `passport JWT verification failed: ${msg}`,
        401,
      );
    }
  } else if (cfg.passport.dev) {
    // Local/dev stub only — no cryptographic verify.
    const decoded = decodeJwtPayload(token);
    if (!decoded) {
      throw new GateError("unauthorized", "invalid passport token", 401);
    }
    payload = decoded;
    if (cfg.passport.issuer && payload.iss !== cfg.passport.issuer) {
      throw new GateError("unauthorized", "passport issuer mismatch", 401);
    }
    if (cfg.passport.audience) {
      const aud = payload.aud;
      const ok = Array.isArray(aud)
        ? aud.includes(cfg.passport.audience)
        : aud === cfg.passport.audience;
      if (!ok) {
        throw new GateError("unauthorized", "passport audience mismatch", 401);
      }
    }
    if (typeof payload.exp === "number" && payload.exp * 1000 < Date.now()) {
      throw new GateError("unauthorized", "passport token expired", 401);
    }
  } else {
    throw new GateError(
      "unauthorized",
      "Identyclaw Passport requires ATELIER_PASSPORT_JWKS_URL (or passport.dev for local unsigned fixtures only)",
      401,
    );
  }

  const claim = cfg.passport.actorClaim || "actor_id";
  const mapped =
    (typeof payload[claim] === "string" && payload[claim]) ||
    (typeof payload.sub === "string" && payload.sub) ||
    "";
  if (!mapped) {
    throw new GateError(
      "unauthorized",
      `passport token missing ${claim}/sub`,
      401,
    );
  }
  if (!cfg.users.includes(mapped)) {
    throw new GateError(
      "forbidden",
      "passport identity not in ATELIER_USERS",
      403,
    );
  }
  return { actor: mapped, via: "passport" };
}

function decodeJwtPayload(token: string): Record<string, unknown> | null {
  try {
    const parts = token.split(".");
    if (parts.length !== 3) return null;
    const json = Buffer.from(
      parts[1].replace(/-/g, "+").replace(/_/g, "/"),
      "base64",
    ).toString("utf8");
    return JSON.parse(json) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function decodeJwtHeader(token: string): Record<string, unknown> | null {
  try {
    const parts = token.split(".");
    if (parts.length !== 3) return null;
    const json = Buffer.from(
      parts[0].replace(/-/g, "+").replace(/_/g, "/"),
      "base64",
    ).toString("utf8");
    return JSON.parse(json) as Record<string, unknown>;
  } catch {
    return null;
  }
}

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;

/** Hash an API key with salted scrypt (preferred). Legacy sha256: still verified. */
export function hashApiKey(plaintext: string): string {
  const salt = randomBytes(16);
  const hash = scryptSync(plaintext, salt, 32, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
  });
  return `kdf=scrypt$N=${SCRYPT_N}$r=${SCRYPT_R}$p=${SCRYPT_P}$${salt.toString("base64url")}$${hash.toString("base64url")}`;
}

/** Legacy unsalted digest — kept for migration/tests only. */
export function hashApiKeySha256(plaintext: string): string {
  return `sha256:${sha256Hex(plaintext)}`;
}
