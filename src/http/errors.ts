import type { Response } from "express";
import { ulid } from "ulid";
import type { GateError } from "../types.js";

export type ApiErrorBody = {
  error: {
    code: string;
    message: string;
    details?: Record<string, unknown>;
  };
  requestId: string;
  timestamp: string;
};

/** Map gate snake codes to SCREAMING_SNAKE API codes. */
export function toApiErrorCode(code: string): string {
  return code.toUpperCase();
}

export function sendError(
  res: Response,
  opts: {
    statusCode: number;
    requestId: string;
    code: string;
    message: string;
    details?: Record<string, unknown>;
  },
): void {
  const body: ApiErrorBody = {
    error: {
      code: opts.code,
      message: opts.message,
      ...(opts.details ? { details: opts.details } : {}),
    },
    requestId: opts.requestId,
    timestamp: new Date().toISOString(),
  };
  res.status(opts.statusCode).json(body);
}

export function sendGateError(
  res: Response,
  err: GateError,
  requestId?: string,
): void {
  sendError(res, {
    statusCode: err.status,
    requestId: requestId || ulid(),
    code: toApiErrorCode(err.code),
    message: err.message,
    ...(err.details ? { details: err.details } : {}),
  });
}

export function ensureRequestId(existing?: string): string {
  return existing && existing.length > 0 ? existing : ulid();
}
