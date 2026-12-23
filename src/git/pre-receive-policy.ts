/**
 * Shared push policy for the bare-repo pre-receive hook.
 *
 * Rules:
 * - Direct pushes to main/master are denied unless the one-time gate push
 *   token in atelier-gate.allow matches ATELIER_GATE_PUSH_TOKEN (env
 *   ATELIER_GATE is ignored; file presence alone is not enough).
 * - All other refs are denied, including tags and former agent proposal
 *   branches. Writes go through the gate HTTP/MCP API.
 * - A valid gate token never authorizes non-main refs.
 */

type ReceiveUpdate = {
  oldSha: string;
  newSha: string;
  ref: string;
};

type PolicyEnv = {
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

type PolicyVerdict = { ok: true } | { ok: false; message: string };

function gateTokenMatches(env: PolicyEnv): boolean {
  const fileTok = (env.gateAllowToken || "").trim();
  const envTok = (env.ATELIER_GATE_PUSH_TOKEN || "").trim();
  return Boolean(fileTok && envTok && fileTok === envTok);
}

function evaluateReceiveUpdate(
  update: ReceiveUpdate,
  env: PolicyEnv,
): PolicyVerdict {
  const { ref } = update;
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

  return {
    ok: false,
    message: `atelier: ref ${ref} not allowed (only main via gate)`,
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
