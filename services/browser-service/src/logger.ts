import pino from "pino";

export type LogLevel = "fatal" | "error" | "warn" | "info" | "debug" | "trace" | "silent";

export interface Logger {
  fatal: LogFn;
  error: LogFn;
  warn: LogFn;
  info: LogFn;
  debug: LogFn;
  trace: LogFn;
  child: (bindings: Record<string, unknown>) => Logger;
}

type LogFn = (obj: Record<string, unknown>, msg?: string) => void;

/** Structured JSON logging. No secrets are ever logged; callers pass only ids. */
export function createLogger(level: string = "info", bindings: Record<string, unknown> = {}): Logger {
  const base = pino({
    level,
    base: { service: "price-track-browser-service", ...bindings },
    timestamp: pino.stdTimeFunctions.isoTime,
    redact: {
      paths: [
        "req.headers.authorization",
        "req.headers.x-api-key",
        "headers.authorization",
        "authorization",
        "apiKey",
        "*.apiKey",
        "secret",
        "*.secret",
      ],
      censor: "[redacted]",
    },
    formatters: {
      level: (label) => ({ level: label }),
    },
  });

  return base as unknown as Logger;
}

export const silentLogger: Logger = {
  fatal: () => {},
  error: () => {},
  warn: () => {},
  info: () => {},
  debug: () => {},
  trace: () => {},
  child: () => silentLogger,
};
