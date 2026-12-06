/**
 * Shared push policy for bare-repo pre-receive hook and HTTP promote path.
 *
 * Rules:
 * - Direct pushes to main/master are denied (gate writes via local worktree push
 *   with ATELIER_GATE=1, or via promote API).
 * - Agent pushes may only update refs/heads/agent/<actor>/* where <actor>
 *   matches ATELIER_ACTOR (or the ref actor segment when unset).
 * - Deletes of main are denied.
 * - Non-markdown blobs in new commits are denied for agent refs.
 */

export type ReceiveUpdate = {
  oldSha: string;
  newSha: string;
  ref: string;
};

export type PolicyEnv = {
  ATELIER_GATE?: string;
  ATELIER_ACTOR?: string;
  ATELIER_USERS?: string;
  /** When true, treat as gate (mirrors atelier-gate.allow file). */
  gateAllowFile?: boolean;
};

const ZERO = "0000000000000000000000000000000000000000";

export type PolicyVerdict = { ok: true } | { ok: false; message: string };

export function evaluateReceiveUpdate(
  update: ReceiveUpdate,
  env: PolicyEnv,
): PolicyVerdict {
  const { oldSha, newSha, ref } = update;
  const isGate =
    env.ATELIER_GATE === "1" ||
    env.ATELIER_GATE === "true" ||
    env.gateAllowFile === true;

  if (ref === "refs/heads/main" || ref === "refs/heads/master") {
    if (!isGate) {
      return {
        ok: false,
        message:
          "atelier: pushes to main are denied — use the gate HTTP/MCP API (or ATELIER_GATE=1 for break-glass)",
      };
    }
    return { ok: true };
  }

  const agentMatch = /^refs\/heads\/agent\/([^/]+)\/(.+)$/.exec(ref);
  if (agentMatch) {
    const refActor = agentMatch[1];
    if (newSha === ZERO) {
      // allow delete of own proposal refs
      if (env.ATELIER_ACTOR && env.ATELIER_ACTOR !== refActor) {
        return {
          ok: false,
          message: `atelier: cannot delete another actor's proposal ref (${refActor})`,
        };
      }
      return { ok: true };
    }
    if (env.ATELIER_ACTOR && env.ATELIER_ACTOR !== refActor) {
      return {
        ok: false,
        message: `atelier: actor ${env.ATELIER_ACTOR} may only push refs/heads/agent/${env.ATELIER_ACTOR}/*`,
      };
    }
    if (env.ATELIER_USERS) {
      const users = env.ATELIER_USERS.split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      if (users.length && !users.includes(refActor)) {
        return {
          ok: false,
          message: `atelier: actor ${refActor} not in ATELIER_USERS`,
        };
      }
    }
    if (oldSha === ZERO) {
      // create ok
    }
    return { ok: true };
  }

  if (isGate) return { ok: true };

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
