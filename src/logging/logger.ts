/**
 * Application logger — Winston console (+ optional Loki), injected into
 * `@rodit/rodit-auth-be` via setLogger so SDK and gate share one transport stack.
 */
import { createRequire } from "node:module";
import winston from "winston";
import LokiTransport from "winston-loki";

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

export type LoggerConfig = {
  logLevel: string;
  serviceName: string;
  lokiUrl?: string;
  lokiBasicAuth?: string;
  lokiTlsSkipVerify?: boolean;
};

type LokiOptions = ConstructorParameters<typeof LokiTransport>[0] & {
  ssl?: { rejectUnauthorized: boolean };
};

const require = createRequire(import.meta.url);

let maxLevel: LogLevel = "info";
let winstonLogger: winston.Logger | null = null;
let configured = false;

function isLogLevel(v: string | undefined): v is LogLevel {
  return v === "error" || v === "warn" || v === "info" || v === "debug";
}

function bootstrapConsole(
  message: string,
  meta: Record<string, unknown>,
): void {
  process.stdout.write(
    `${JSON.stringify({
      level: "info",
      message,
      timestamp: new Date().toISOString(),
      component: "LoggerBootstrap",
      ...meta,
    })}\n`,
  );
}

function injectIntoSdk(custom: winston.Logger): void {
  try {
    const sdk = require("@rodit/rodit-auth-be") as {
      logger?: { setLogger?: (l: unknown) => void };
    };
    sdk.logger?.setLogger?.(custom);
  } catch (e) {
    bootstrapConsole("SDK setLogger skipped", {
      operation: "logger.setLogger",
      result: "failure",
      resultText: e instanceof Error ? e.message : String(e),
    });
  }
}

/** Build Winston transports and inject into the Rodit SDK logger facade. */
export function configureLogger(opts: LoggerConfig): void {
  const level = isLogLevel(opts.logLevel) ? opts.logLevel : "info";
  maxLevel = level;

  const transports: winston.transport[] = [
    new winston.transports.Console({
      format: winston.format.json(),
      level,
    }),
  ];

  if (opts.lokiUrl) {
    const lokiOptions: LokiOptions = {
      host: opts.lokiUrl,
      labels: {
        app: opts.serviceName,
        service_name: opts.serviceName,
      },
      json: true,
      level,
      batching: false,
      gracefulShutdown: true,
      replaceTimestamp: true,
      timeout: 10_000,
      interval: 1,
    };
    if (opts.lokiBasicAuth) {
      lokiOptions.basicAuth = opts.lokiBasicAuth;
    }
    if (opts.lokiTlsSkipVerify) {
      lokiOptions.ssl = { rejectUnauthorized: false };
      bootstrapConsole(
        "LOKI_TLS_SKIP_VERIFY is enabled; Loki TLS certificate verification disabled",
        {
          operation: "lokiTlsSkipVerify",
          result: "success",
        },
      );
    }
    const loki = new LokiTransport(lokiOptions);
    loki.on("error", (err: Error) => {
      bootstrapConsole("winston-loki transport error", {
        operation: "lokiTransportError",
        result: "source_error",
        resultText: err?.message,
      });
    });
    transports.push(loki);
  } else if (!configured) {
    bootstrapConsole("LOKI_URL not set; using console transport only", {
      operation: "skipLokiTransport",
      result: "success",
    });
  }

  winstonLogger = winston.createLogger({
    level,
    format: winston.format.json(),
    defaultMeta: { service_name: opts.serviceName },
    transports,
  });
  injectIntoSdk(winstonLogger);
  configured = true;
}

/** Level-only update before full configure (tests / early boot). */
export function setLogLevel(level: string | undefined): void {
  if (isLogLevel(level)) {
    maxLevel = level;
    winstonLogger?.configure({ level });
  }
}

function ensureLogger(): winston.Logger {
  if (!winstonLogger) {
    winstonLogger = winston.createLogger({
      level: maxLevel,
      format: winston.format.json(),
      transports: [
        new winston.transports.Console({
          format: winston.format.json(),
          level: maxLevel,
        }),
      ],
    });
  }
  return winstonLogger;
}

function emit(
  level: LogLevel,
  message: string,
  context: LogContext,
  err?: unknown,
): void {
  const base = ensureLogger();
  const error =
    context.error ??
    (err instanceof Error
      ? {
          name: err.name,
          message: err.message,
          ...("code" in err
            ? { code: String((err as { code?: string }).code) }
            : {}),
          ...(maxLevel === "debug" ? { stack: err.stack } : {}),
        }
      : err
        ? { message: String(err) }
        : undefined);

  base.log(level, message, {
    timestamp: new Date().toISOString(),
    ...context,
    ...(error ? { error } : {}),
  });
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
    emit("error", message, context, err);
  },
};
