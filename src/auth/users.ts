import { GateError } from "../types.js";

export type AuthConfig = {
  /** comma-separated actor ids */
  users: string[];
  /** actor_id=api_key pairs, comma-separated */
  apiKeys: Map<string, string>;
  /** optional deploy-time breakglass key → actor "breakglass" */
  breakglassKey?: string;
};

export function loadAuthFromEnv(env: NodeJS.ProcessEnv = process.env): AuthConfig {
  const users = (env.ATELIER_USERS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const apiKeys = new Map<string, string>();
  for (const part of (env.ATELIER_API_KEYS || "").split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const actor = trimmed.slice(0, eq).trim();
    const key = trimmed.slice(eq + 1).trim();
    if (actor && key) apiKeys.set(key, actor);
  }
  return {
    users,
    apiKeys,
    breakglassKey: env.ATELIER_BREAKGLASS_KEY || undefined,
  };
}

export function authenticate(
  cfg: AuthConfig,
  authorizationHeader: string | undefined,
): { actor: string; breakglass: boolean } {
  if (!authorizationHeader?.startsWith("Bearer ")) {
    throw new GateError("unauthorized", "Bearer token required", 401);
  }
  const token = authorizationHeader.slice("Bearer ".length).trim();
  if (!token) throw new GateError("unauthorized", "empty token", 401);

  if (cfg.breakglassKey && token === cfg.breakglassKey) {
    return { actor: "breakglass", breakglass: true };
  }

  const actor = cfg.apiKeys.get(token);
  if (!actor) throw new GateError("unauthorized", "invalid api key", 401);
  if (!cfg.users.includes(actor)) {
    throw new GateError("forbidden", "actor not in ATELIER_USERS", 403);
  }
  return { actor, breakglass: false };
}

/** Passport hook placeholder for a later Identyclaw integration. */
export function authenticatePassportStub(): never {
  throw new GateError(
    "unauthorized",
    "Identyclaw Passport auth not implemented in v0.1; use API keys",
    401,
  );
}
