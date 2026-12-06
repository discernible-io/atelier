export type LogLevel = "error" | "warn" | "info" | "debug";
export type LogResult = "success" | "failure" | "error" | "source_error";

export type LogContext = {
  component: string;
  requestId?: string;
  operation?: string;
  sourceId?: string;
  result?: LogResult;
  resultText?: string;
  error?: {
    name?: string;
    message: string;
    code?: string;
    stack?: string;
  };
  [key: string]: unknown;
};

const LEVEL_ORDER: Record<LogLevel, number> = {
  error: 0,
  warn: 1,
  info: 2,
  debug: 3,
};

let maxLevel: LogLevel = "info";

export function setLogLevel(level: string | undefined): void {
  if (
    level === "error" ||
    level === "warn" ||
    level === "info" ||
    level === "debug"
  ) {
    maxLevel = level;
  }
}

function shouldLog(level: LogLevel): boolean {
  return LEVEL_ORDER[level] <= LEVEL_ORDER[maxLevel];
}

function emit(level: LogLevel, message: string, context: LogContext): void {
  if (!shouldLog(level)) return;
  const line = {
    level,
    message,
    timestamp: new Date().toISOString(),
    ...context,
  };
  const text = JSON.stringify(line);
  if (level === "error") process.stderr.write(`${text}\n`);
  else process.stdout.write(`${text}\n`);
}

export const logger = {
  debug(message: string, context: LogContext) {
    emit("debug", message, context);
  },
  info(message: string, context: LogContext) {
    emit("info", message, context);
  },
  warn(message: string, context: LogContext) {
    emit("warn", message, context);
  },
  error(message: string, context: LogContext, err?: unknown) {
    const error =
      context.error ??
      (err instanceof Error
        ? {
            name: err.name,
            message: err.message,
            ...(err instanceof Error && "code" in err
              ? { code: String((err as { code?: string }).code) }
              : {}),
            ...(maxLevel === "debug" ? { stack: err.stack } : {}),
          }
        : err
          ? { message: String(err) }
          : undefined);
    emit("error", message, { ...context, ...(error ? { error } : {}) });
  },
};
