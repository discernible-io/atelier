/**
 * CJS bridge for @rodit/rodit-auth-be (package is CommonJS; atelier is ESM).
 */
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

// biome-ignore lint/suspicious/noExplicitAny: CJS SDK surface has no usable types
type AnyFn = (...args: any[]) => any;

export type RoditSdk = {
  RoditClient: {
    create: (
      role: string | Record<string, unknown>,
    ) => Promise<RoditClientLike>;
  };
  validateConfig: (logger?: unknown) => void;
  setExpressSessionStore: (store: unknown) => void;
  login_client_withnep413: AnyFn;
  logout_client?: AnyFn;
  /**
   * Host challenge helper (rodit-auth-be >= 11): issues
   * { timestamp, timestamp_iso, nonce } — the nonce is mandatory on
   * POST /api/login since 11.0.0 (CWE-294/307).
   */
  createLoginTimestampChallenge?: AnyFn;
  sendError: AnyFn;
  errorResponse: { sendError: AnyFn };
  logger: {
    setLogger?: AnyFn;
    info?: AnyFn;
    warn?: AnyFn;
    error?: AnyFn;
    infoWithContext?: AnyFn;
    warnWithContext?: AnyFn;
    errorWithContext?: AnyFn;
  };
};

export type RoditClientLike = {
  authenticate: AnyFn;
  authenticateForLogout?: AnyFn;
  login_client: AnyFn;
  logout_client?: AnyFn;
  getConfigOwnRodit: () => Promise<unknown>;
  sendWebhookToEndpoint?: AnyFn;
  send_webhook?: AnyFn;
};

export function loadRoditSdk(): RoditSdk {
  return require("@rodit/rodit-auth-be") as RoditSdk;
}
