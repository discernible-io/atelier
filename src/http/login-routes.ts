import {
  type NextFunction,
  type Request,
  type Response,
  Router,
} from "express";
import { ulid } from "ulid";
import type { RoditRuntime } from "../auth/rodit.js";
import { logger } from "../logging/logger.js";

function isNep413LoginBody(body: unknown): boolean {
  if (!body || typeof body !== "object") return false;
  const b = body as Record<string, unknown>;
  return !!(b.signature && b.message && b.nonce && b.recipient);
}

function parseCanonicalTimestampIsoToUnixSeconds(
  timestampIso: unknown,
): number | null {
  if (typeof timestampIso !== "string") return null;
  const trimmed = timestampIso.trim();
  if (!trimmed) return null;
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms) || ms <= 0 || ms % 1000 !== 0) return null;
  if (new Date(ms).toISOString() !== trimmed) return null;
  const unixSeconds = Math.floor(ms / 1000);
  if (!Number.isSafeInteger(unixSeconds) || unixSeconds <= 0) return null;
  return unixSeconds;
}

function resolveLoginTimestampFromBody(body: Record<string, unknown>): {
  value: number | null;
  error: string | null;
  message: string | null;
} {
  const hasTimestamp =
    body.timestamp !== undefined &&
    body.timestamp !== null &&
    !(typeof body.timestamp === "string" && body.timestamp.trim() === "");
  const hasTimestampIso =
    body.timestamp_iso !== undefined &&
    body.timestamp_iso !== null &&
    !(
      typeof body.timestamp_iso === "string" && body.timestamp_iso.trim() === ""
    );

  if (hasTimestamp && hasTimestampIso) {
    return {
      value: null,
      error: "LOGIN_TIMESTAMP_AMBIGUOUS",
      message:
        "Send exactly one timestamp format: timestamp OR timestamp_iso, not both.",
    };
  }

  if (hasTimestampIso) {
    const parsed = parseCanonicalTimestampIsoToUnixSeconds(body.timestamp_iso);
    if (parsed === null) {
      return {
        value: null,
        error: "INVALID_LOGIN_TIMESTAMP",
        message:
          "Invalid timestamp_iso. Use the canonical ISO string from GET /api/login/timestamp.",
      };
    }
    return { value: parsed, error: null, message: null };
  }

  if (hasTimestamp) {
    if (
      typeof body.timestamp !== "number" ||
      !Number.isSafeInteger(body.timestamp) ||
      body.timestamp <= 0
    ) {
      return {
        value: null,
        error: "INVALID_LOGIN_TIMESTAMP",
        message:
          "Invalid timestamp. Use the Unix-seconds value from GET /api/login/timestamp.",
      };
    }
    return { value: body.timestamp, error: null, message: null };
  }

  return {
    value: null,
    error: "INVALID_LOGIN_TIMESTAMP",
    message:
      "Provide exactly one of timestamp or timestamp_iso from GET /api/login/timestamp.",
  };
}

function sendSdkError(
  runtime: RoditRuntime | null,
  res: Response,
  opts: {
    statusCode: number;
    requestId: string;
    code: string;
    message: string;
  },
): void {
  if (runtime?.sdk.sendError) {
    runtime.sdk.sendError(res, opts);
    return;
  }
  if (runtime?.sdk.errorResponse?.sendError) {
    runtime.sdk.errorResponse.sendError(res, opts);
    return;
  }
  res.status(opts.statusCode).json({
    error: { code: opts.code, message: opts.message },
    requestId: opts.requestId,
    timestamp: new Date().toISOString(),
  });
}

/**
 * Public federated login routes (lastcradle-shaped).
 * Mount under `/api` before the global Bearer gate.
 */
export function createLoginRouter(
  getRuntime: () => RoditRuntime | null,
): Router {
  const router = Router();

  router.get("/login/timestamp", async (req: Request, res: Response) => {
    const requestId =
      (req as Request & { requestId?: string }).requestId || ulid();
    try {
      // rodit-auth-be >= 11 issues a CSPRNG nonce here; POST /api/login
      // rejects legacy no-nonce bodies (LOGIN_NONCE_REQUIRED). Fall back to
      // a plain timestamp when federated auth is disabled (login is 503 then
      // anyway) or an older SDK build is installed.
      const challenge = getRuntime()?.sdk?.createLoginTimestampChallenge?.();
      const c = (challenge ? await challenge : undefined) as
        | { timestamp?: unknown; timestamp_iso?: unknown; nonce?: unknown }
        | undefined;
      if (
        c &&
        typeof c.timestamp === "number" &&
        typeof c.timestamp_iso === "string" &&
        typeof c.nonce === "string" &&
        c.nonce
      ) {
        res.status(200).json({
          timestamp: c.timestamp,
          timestamp_iso: c.timestamp_iso,
          nonce: c.nonce,
          // I-6: the canonical string at the point of use — first-attempt
          // logins stop failing on a guessable payload shape.
          hint: "sign identifier + timestamp_iso + nonce (Ed25519, base64url) and POST /api/login",
          requestId,
        });
        return;
      }
      const timestamp = Math.floor(Date.now() / 1000);
      const timestamp_iso = new Date(timestamp * 1000).toISOString();
      res.status(200).json({ timestamp, timestamp_iso, requestId });
    } catch (e) {
      logger.error(
        "login timestamp failed",
        {
          component: "auth",
          operation: "login.timestamp",
          sourceId: "http/login-routes",
          result: "error",
          requestId,
          resultText: e instanceof Error ? e.message : String(e),
        },
        e,
      );
      sendSdkError(getRuntime(), res, {
        statusCode: 500,
        requestId,
        code: "AGENT_AUTH_PARAMS_FAILED",
        message: e instanceof Error ? e.message : "timestamp failed",
      });
    }
  });

  router.post("/login", async (req: Request, res: Response) => {
    const requestId =
      (req as Request & { requestId?: string }).requestId || ulid();
    const runtime = getRuntime();
    if (!runtime) {
      return sendSdkError(null, res, {
        statusCode: 503,
        requestId,
        code: "AUTH_SERVICE_UNAVAILABLE",
        message: "Federated auth is not enabled or not initialized",
      });
    }

    const { client, sdk } = runtime;
    try {
      if (isNep413LoginBody(req.body)) {
        const config_own_rodit = await client.getConfigOwnRodit();
        if (!config_own_rodit) {
          return sendSdkError(runtime, res, {
            statusCode: 500,
            requestId,
            code: "SERVER_CONFIG_NOT_INITIALIZED",
            message: "Server RODiT configuration not initialized",
          });
        }
        await sdk.login_client_withnep413(req, res, config_own_rodit);
        return;
      }

      const body = (req.body || {}) as Record<string, unknown>;
      const timestampResolution = resolveLoginTimestampFromBody(body);
      if (timestampResolution.value === null) {
        return sendSdkError(runtime, res, {
          statusCode: 400,
          requestId,
          code: timestampResolution.error || "INVALID_LOGIN_TIMESTAMP",
          message: timestampResolution.message || "invalid timestamp",
        });
      }

      req.body.timestamp = timestampResolution.value;
      if (Object.prototype.hasOwnProperty.call(req.body, "timestamp_iso")) {
        req.body.timestamp_iso = undefined;
      }

      await client.login_client(req, res);
    } catch (e) {
      logger.error(
        "login failed",
        {
          component: "auth",
          operation: "login",
          sourceId: "http/login-routes",
          result: "error",
          requestId,
          resultText: e instanceof Error ? e.message : String(e),
        },
        e,
      );
      if (!res.headersSent) {
        sendSdkError(runtime, res, {
          statusCode: 500,
          requestId,
          code: "AUTHENTICATION_FAILED",
          message: e instanceof Error ? e.message : "authentication failed",
        });
      }
    }
  });

  const authenticateForLogout = (
    req: Request,
    res: Response,
    next: NextFunction,
  ) => {
    const runtime = getRuntime();
    if (!runtime) {
      return sendSdkError(null, res, {
        statusCode: 503,
        requestId:
          (req as Request & { requestId?: string }).requestId || ulid(),
        code: "AUTH_SERVICE_UNAVAILABLE",
        message: "Federated auth is not enabled or not initialized",
      });
    }
    if (typeof runtime.client.authenticateForLogout === "function") {
      return runtime.client.authenticateForLogout(req, res, next);
    }
    return runtime.client.authenticate(req, res, next);
  };

  router.post(
    "/logout",
    authenticateForLogout,
    async (req: Request, res: Response) => {
      const requestId =
        (req as Request & { requestId?: string }).requestId || ulid();
      const runtime = getRuntime();
      if (!runtime) {
        return sendSdkError(null, res, {
          statusCode: 503,
          requestId,
          code: "AUTH_SERVICE_UNAVAILABLE",
          message: "Federated auth is not enabled or not initialized",
        });
      }
      try {
        if (typeof runtime.client.logout_client === "function") {
          await runtime.client.logout_client(req, res);
          return;
        }
        // Fallback: SDK may expose logout on the module, not the client instance.
        if (typeof runtime.sdk.logout_client === "function") {
          await runtime.sdk.logout_client(req, res);
          return;
        }
        sendSdkError(runtime, res, {
          statusCode: 501,
          requestId,
          code: "LOGOUT_NOT_SUPPORTED",
          message: "logout_client not available in this SDK build",
        });
      } catch (e) {
        if (!res.headersSent) {
          sendSdkError(runtime, res, {
            statusCode: 500,
            requestId,
            code: "LOGOUT_FAILED",
            message: e instanceof Error ? e.message : "logout failed",
          });
        }
      }
    },
  );

  return router;
}
