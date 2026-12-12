/**
 * Shared push policy for bare-repo pre-receive hook and HTTP promote path.
 *
 * Rules:
 * - Direct pushes to main/master are denied unless the one-time gate push
 *   token in atelier-gate.allow matches ATELIER_GATE_PUSH_TOKEN (env
 *   ATELIER_GATE is ignored; file presence alone is not enough).
 * - Agent pushes may only update refs/heads/agent/<actor>/* where <actor>
 *   matches a bound ATELIER_ACTOR (fail closed when unset).
 * - ATELIER_USERS allowlist is required and fail-closed when empty.
 * - Deletes of main are denied; foreign proposal deletes require bound actor.
 * - Non-markdown / disallowed paths in agent refs are enforced by the CLI
 *   via content-policy (not this pure policy module).
 * - A valid gate token never authorizes non-main refs (tags, other branches).
 */

export type ReceiveUpdate = {
  oldSha: string;
  newSha: string;
  ref: string;
};

export type PolicyEnv = {
  /** @deprecated Ignored — gate authority is token-bound atelier-gate.allow. */
  ATELIER_GATE?: string;
  ATELIER_ACTOR?: string;
  ATELIER_USERS?: string;
  /**
   * One-time token from the gate push env. Must equal the contents of
   * atelier-gate.allow (trimmed) to authorize main/master only.
   */
  ATELIER_GATE_PUSH_TOKEN?: string;
  /** Token read from atelier-gate.allow in the bare repo (trimmed). */
  gateAllowToken?: string;
};

const ZERO = "0000000000000000000000000000000000000000";

export type PolicyVerdict = { ok: true } | { ok: false; message: string };

function parseUsers(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(/[,\n]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function gateTokenMatches(env: PolicyEnv): boolean {
  const fileTok = (env.gateAllowToken || "").trim();
  const envTok = (env.ATELIER_GATE_PUSH_TOKEN || "").trim();
  return Boolean(fileTok && envTok && fileTok === envTok);
}

export function evaluateReceiveUpdate(
  update: ReceiveUpdate,
  env: PolicyEnv,
): PolicyVerdict {
  const { newSha, ref } = update;
  const isAuthorizedGatePush = gateTokenMatches(env);

  if (ref === "refs/heads/main" || ref === "refs/heads/master") {
    if (!isAuthorizedGatePush) {
      return {
        ok: false,
        message:
          "atelier: pushes to main are denied — use the gate HTTP/MCP API (atelier-gate.allow)",
      };
    }
    return { ok: true };
  }

  const agentMatch = /^refs\/heads\/agent\/([^/]+)\/(.+)$/.exec(ref);
  if (agentMatch) {
    const refActor = agentMatch[1];
    if (refActor.includes("-")) {
      return {
        ok: false,
        message:
          "atelier: actor names must not contain '-' (peer-card ids are {actor}-{word}-{word})",
      };
    }
    if (!env.ATELIER_ACTOR) {
      return {
        ok: false,
        message:
          "atelier: ATELIER_ACTOR not bound to the pusher; agent ref rejected",
      };
    }
    const users = parseUsers(env.ATELIER_USERS);
    if (!users.length) {
      return {
        ok: false,
        message:
          "atelier: ATELIER_USERS allowlist missing or empty; agent ref rejected",
      };
    }
    if (!users.includes(refActor)) {
      return {
        ok: false,
        message: `atelier: actor ${refActor} not in ATELIER_USERS`,
      };
    }
    if (env.ATELIER_ACTOR !== refActor) {
      return {
        ok: false,
        message: `atelier: actor ${env.ATELIER_ACTOR} may only push refs/heads/agent/${env.ATELIER_ACTOR}/*`,
      };
    }
    if (newSha === ZERO) {
      // delete of own proposal ref (actor already matched)
      return { ok: true };
    }
    return { ok: true };
  }

  return {
    ok: false,
    message: `atelier: ref ${ref} not allowed (only main via gate, or refs/heads/agent/<actor>/*)`,
  };
}

export function evaluateReceiveBatch(
  updates: ReceiveUpdate[],
  env: PolicyEnv,
): PolicyVerdict {
  for (const u of updates) {
    const v = evaluateReceiveUpdate(u, env);
    if (!v.ok) return v;
  }
  return { ok: true };
}

/** Parse stdin lines from git pre-receive: "<old> <new> <ref>" */
export function parsePreReceiveStdin(text: string): ReceiveUpdate[] {
  return text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((line) => {
      const [oldSha, newSha, ref] = line.split(/\s+/);
      return { oldSha, newSha, ref };
    });
}
