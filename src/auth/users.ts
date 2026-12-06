import { createHash, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import type { AtelierConfig } from "../config.js";
import { GateError } from "../types.js";

export type AuthConfig = {
  users: string[];
  apiKeys: Map<string, string>;
  apiKeyHashes: Map<string, string>;
  breakglassKey?: string;
  passport?: PassportConfig;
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
  breakglass: boolean;
  via: "api_key" | "breakglass" | "passport";
};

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

function parseKeyPairs(raw: string): {
  plaintext: Map<string, string>;
  hashes: Map<string, string>;
} {
  const plaintext = new Map<string, string>();
  const hashes = new Map<string, string>();
  for (const part of raw.split(/[,\n]/)) {
    const trimmed = part.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const actor = trimmed.slice(0, eq).trim();
    const key = trimmed.slice(eq + 1).trim();
    if (!actor || !key) continue;
    if (key.startsWith("sha256:")) {
      hashes.set(key.slice("sha256:".length).toLowerCase(), actor);
      continue;
    }
    plaintext.set(key, actor);
  }
  return { plaintext, hashes };
}

export function loadAuthFromConfig(cfg: AtelierConfig): AuthConfig {
  const users = cfg.users
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  let rawKeys = cfg.apiKeys;
  if (cfg.apiKeysFile && fs.existsSync(cfg.apiKeysFile)) {
    const fileBody = fs.readFileSync(cfg.apiKeysFile, "utf8");
    rawKeys = rawKeys ? `${rawKeys}\n${fileBody}` : fileBody;
  }

  const { plaintext, hashes } = parseKeyPairs(rawKeys);

  return {
    users,
    apiKeys: plaintext,
    apiKeyHashes: hashes,
    breakglassKey: cfg.breakglassKey,
    passport: {
      enabled: cfg.passport.enabled,
      jwksUrl: cfg.passport.jwksUrl,
      audience: cfg.passport.audience,
      issuer: cfg.passport.issuer,
      actorClaim: cfg.passport.actorClaim,
      dev: cfg.passport.dev,
      trustUnverified: cfg.passport.trustUnverified,
    },
  };
}

/** Build AuthConfig from raw pieces (tests / one-offs). */
export function authConfigFromParts(input: {
  users: string[];
  apiKeysRaw?: string;
  breakglassKey?: string;
  passport?: Partial<PassportConfig>;
}): AuthConfig {
  const { plaintext, hashes } = parseKeyPairs(input.apiKeysRaw || "");
  return {
    users: input.users,
    apiKeys: plaintext,
    apiKeyHashes: hashes,
    breakglassKey: input.breakglassKey,
    passport: {
      enabled: false,
      actorClaim: "actor_id",
      dev: false,
      trustUnverified: false,
      ...input.passport,
    },
  };
}

function matchApiKey(cfg: AuthConfig, token: string): string | undefined {
  const direct = cfg.apiKeys.get(token);
  if (direct) return direct;
  const digest = sha256Hex(token);
  for (const [hash, actor] of cfg.apiKeyHashes) {
    if (safeEqualHex(hash, digest)) return actor;
  }
  return undefined;
}

export function assertKnownActor(cfg: AuthConfig, actor: string): void {
  if (!actor) return;
  if (actor === "breakglass" || actor === "atelier") return;
  if (!cfg.users.includes(actor)) {
    throw new GateError(
      "unknown_actor",
      `actor "${actor}" is not in ATELIER_USERS`,
      400,
    );
  }
}

export function authenticate(
  cfg: AuthConfig,
  authorizationHeader: string | undefined,
): AuthResult {
  if (!authorizationHeader?.startsWith("Bearer ")) {
    throw new GateError("unauthorized", "Bearer token required", 401);
  }
  const token = authorizationHeader.slice("Bearer ".length).trim();
  if (!token) throw new GateError("unauthorized", "empty token", 401);

  if (cfg.breakglassKey && token === cfg.breakglassKey) {
    return { actor: "breakglass", breakglass: true, via: "breakglass" };
  }

  const actor = matchApiKey(cfg, token);
  if (actor) {
    if (!cfg.users.includes(actor)) {
      throw new GateError("forbidden", "actor not in ATELIER_USERS", 403);
    }
    return { actor, breakglass: false, via: "api_key" };
  }

  if (cfg.passport?.enabled && token.split(".").length === 3) {
    return authenticatePassport(cfg, token);
  }

  throw new GateError("unauthorized", "invalid api key", 401);
}

export function authenticatePassport(
  cfg: AuthConfig,
  token: string,
): AuthResult {
  if (!cfg.passport?.enabled) {
    throw new GateError(
      "unauthorized",
      "Identyclaw Passport auth is disabled",
      401,
    );
  }

  const payload = decodeJwtPayload(token);
  if (!payload) {
    throw new GateError("unauthorized", "invalid passport token", 401);
  }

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

  if (cfg.passport.jwksUrl) {
    const header = decodeJwtHeader(token);
    if (!header?.kid && !cfg.passport.dev) {
      throw new GateError(
        "unauthorized",
        "passport token missing kid; configure JWKS verification",
        401,
      );
    }
    if (!cfg.passport.dev && !cfg.passport.trustUnverified) {
      throw new GateError(
        "unauthorized",
        "passport JWKS verification requires passport.dev or passport.trustUnverified for trusted ingress",
        401,
      );
    }
  } else if (!cfg.passport.dev) {
    throw new GateError(
      "unauthorized",
      "Identyclaw Passport requires ATELIER_PASSPORT_JWKS_URL (or passport.dev on development)",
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
  return { actor: mapped, breakglass: false, via: "passport" };
}

export function authenticatePassportStub(): never {
  throw new GateError(
    "unauthorized",
    "Identyclaw Passport auth not configured; set ATELIER_PASSPORT_ENABLED=true",
    401,
  );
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

export function hashApiKey(plaintext: string): string {
  return `sha256:${sha256Hex(plaintext)}`;
}
