/**
 * App logs: what the app itself logs, shipped to `/v1/logs` at the level
 * `captureLogs` names (`"errors"` by default, then `"warning"`, `"info"`,
 * `"debug"`; `"off"` ships none). Port of the Python SDK's logging handler.
 *
 * Three ways in, all filtered by the same level:
 *
 * * `logger.info("order {id} paid", { id: 42 })`: the SDK's own logger.
 *   `{name}` placeholders are filled from the attributes, and the message
 *   before filling is kept as `message_template`.
 * * `logStream()`: a writable stream for pino, bunyan or winston JSON
 *   output; the record's own fields become attributes.
 * * `console.*` with `captureConsole: true`. A `%s` / `%d` format string is
 *   kept as `message_template` and its arguments as `message.parameter.<n>`.
 *
 * Inside a request a log carries the request's `trace_id` and
 * `request_span_id` (the span id of the request row), read from the
 * request's `AsyncLocalStorage`, so the dashboard shows the request and its
 * payload next to the log. That needs `captureSpans`; without it, or outside
 * a request, the log is still shipped, without either.
 *
 * A log with an `Error` becomes an `apilens.exception` log with the full
 * exception, unless that error was already reported (by the middleware or
 * `captureException`). The SDK's own diagnostics and anything logged while
 * a log is being shipped are never captured, so capture never recurses.
 */

import type { ApiLensClient } from "./client.js";
import { exceptionContent, MAX_EXCEPTION_PAYLOAD_CHARS, markReported, truncateHeadTail, wasReported } from "./exception.js";
import { builtin } from "./runtime.js";
import { shared } from "./shared.js";
import { currentTraceContext } from "./trace.js";
import type { ApiLensLogRecord, CaptureLogs, Logger } from "./types.js";

export const CAPTURE_LOGS_MODES: readonly CaptureLogs[] = Object.freeze(["off", "errors", "warning", "info", "debug"]);

/** Levels of an app log, lowest first. */
export type LogLevel = "trace" | "debug" | "info" | "warn" | "error" | "fatal";

/** Attributes of an app log: numbers and booleans stay typed. */
export type LogAttributes = Record<string, unknown>;

const MODE_ALIASES: Readonly<Record<string, CaptureLogs>> = { error: "errors", warn: "warning" };
const TRUE = new Set(["1", "true", "yes", "on"]);
const FALSE = new Set(["0", "false", "no", "none", "disabled"]);

// OTel severity numbers; ingest derives the same from the level name.
const SEVERITY: Readonly<Record<LogLevel, number>> = { trace: 1, debug: 5, info: 9, warn: 13, error: 17, fatal: 21 };
const THRESHOLD: Readonly<Record<CaptureLogs, number>> = {
  off: Number.POSITIVE_INFINITY,
  errors: SEVERITY.error,
  warning: SEVERITY.warn,
  info: SEVERITY.info,
  debug: SEVERITY.debug,
};
const WIRE_LEVEL: Readonly<Record<LogLevel, string>> = {
  trace: "TRACE",
  debug: "DEBUG",
  info: "INFO",
  warn: "WARNING",
  error: "ERROR",
  fatal: "CRITICAL",
};

export const MAX_LOG_ATTRIBUTES = 32;
export const MAX_LOG_ATTRIBUTE_CHARS = 512;
const MAX_LOG_MESSAGE_CHARS = 4000;
const DEFAULT_LOGGER_NAME = "app";

/**
 * One of `"off"`, `"errors"`, `"warning"`, `"info"`, `"debug"` (booleans map
 * to `"errors"` / `"off"`; `"error"` and `"warn"` are accepted). Throws for
 * anything else.
 */
export function normalizeCaptureLogs(value: unknown, name = "captureLogs"): CaptureLogs {
  if (value === true || value === undefined) {
    return "errors";
  }
  if (value === false || value === null) {
    return "off";
  }
  const raw = String(value).trim().toLowerCase();
  const mode = MODE_ALIASES[raw] ?? raw;
  if ((CAPTURE_LOGS_MODES as readonly string[]).includes(mode)) {
    return mode as CaptureLogs;
  }
  if (TRUE.has(raw)) {
    return "errors";
  }
  if (FALSE.has(raw)) {
    return "off";
  }
  throw new Error(`${name}: expected one of ${CAPTURE_LOGS_MODES.join(", ")}, got ${JSON.stringify(value)}`);
}

/** Whether `captureLogs` mode `mode` ships a log of `level`. */
export function shipsLevel(mode: CaptureLogs, level: LogLevel): boolean {
  return SEVERITY[level] >= THRESHOLD[mode];
}

// ── Recursion guard ─────────────────────────────────────────────────────────

// Depth of SDK code running on this stack that must not be captured: its own
// diagnostics, and shipping a log (a logged error inside it would loop).
// Shared by every entry point, like the console patch below.
const state = shared("logs", () => ({
  quiet: 0,
  consoleOriginals: new Map<ConsoleMethod, (...args: unknown[]) => void>(),
}));

function withQuiet<T>(fn: () => T): T {
  state.quiet++;
  try {
    return fn();
  } finally {
    state.quiet--;
  }
}

/**
 * `logger` with every method marked as the SDK's own diagnostics, which app
 * log capture ignores (the SDK's default logger is `console`).
 */
export function quietLogger(logger: Logger): Logger {
  const out: Logger = {};
  for (const method of ["debug", "info", "warn", "error"] as const) {
    const fn = logger[method];
    if (typeof fn === "function") {
      out[method] = (...args: unknown[]) => withQuiet(() => fn.apply(logger, args));
    }
  }
  return out;
}

// ── Shipping ────────────────────────────────────────────────────────────────

let clientOf: () => ApiLensClient | undefined = () => undefined;

/** Where app logs go: set once by the client module (`ApiLensClient.current`). */
export function registerLogClient(get: () => ApiLensClient | undefined): void {
  clientOf = get;
}

/** One app log, before it is shaped for the wire. */
export type AppLog = {
  level: LogLevel;
  message: string;
  /** The message before its parameters were filled in. */
  template?: string;
  attributes?: LogAttributes;
  /** An error the log carries: it becomes an exception log. */
  error?: unknown;
  loggerName?: string;
  /** What produced it: `auto.log.console`, `auto.log.pino`, `manual.logger`, ... */
  origin: string;
  timestamp?: Date;
};

/** The live client when it takes app logs of `level`, else undefined. */
function takingClient(level: LogLevel): ApiLensClient | undefined {
  if (state.quiet > 0) {
    return undefined;
  }
  const client = clientOf();
  if (!client || !shipsLevel(client.config.captureLogs, level) || !client.isCapturing()) {
    return undefined;
  }
  return client;
}

/**
 * Queue `log` on the live client when its level is shipped. Never throws: a
 * logging call must not fail because of API Lens.
 */
export function shipLog(log: AppLog): void {
  const client = takingClient(log.level);
  if (!client) {
    return;
  }
  withQuiet(() => {
    try {
      const record = buildLogRecord(client, log);
      if (record) {
        client.captureLog(record);
      }
    } catch {
      // Best effort: the app's own log line has already been written.
    }
  });
}

/** The wire record for `log`, or undefined when its error was already reported. */
export function buildLogRecord(client: ApiLensClient, log: AppLog): ApiLensLogRecord | undefined {
  const error = log.error;
  const hasError = error !== undefined && error !== null;
  if (hasError && wasReported(error)) {
    return undefined;
  }
  const ctx = currentTraceContext();
  const loggerName = String(log.loggerName || DEFAULT_LOGGER_NAME);
  const text = String(log.message ?? "");
  let attributes = logAttributes(log.attributes);
  let message = text;
  let payload = "";
  let wireLogger = loggerName;
  if (hasError) {
    const content = exceptionContent(error);
    message = content.message;
    payload = content.payload;
    attributes = { ...attributes, ...content.attributes, "log.logger": loggerName };
    if (text) {
      attributes["log.message"] = text.slice(0, MAX_LOG_MESSAGE_CHARS);
    }
    wireLogger = "apilens.exception";
    markReported(error);
  }
  return {
    timestamp: (log.timestamp && !Number.isNaN(log.timestamp.getTime()) ? log.timestamp : new Date()).toISOString(),
    environment: client.config.environment,
    project_slug: client.config.projectSlug,
    app_id: client.config.appId,
    level: WIRE_LEVEL[log.level],
    message: message.slice(0, MAX_LOG_MESSAGE_CHARS),
    logger_name: wireLogger,
    endpoint_method: "",
    endpoint_path: "",
    status_code: 0,
    consumer_id: "",
    consumer_name: "",
    consumer_group: "",
    trace_id: ctx?.traceId ?? "",
    span_id: ctx?.spanId ?? "",
    payload: truncateHeadTail(payload, MAX_EXCEPTION_PAYLOAD_CHARS),
    ...(Object.keys(attributes).length > 0 ? { attributes } : {}),
    release: "",
    commit: "",
    ...(log.template ? { message_template: log.template.slice(0, MAX_LOG_MESSAGE_CHARS) } : {}),
    origin: log.origin,
    request_span_id: ctx?.spanId ?? "",
  };
}

/**
 * A JSON value for an attribute: numbers, booleans and short text as they
 * are, objects and arrays as they are when they serialise, anything else as
 * its (bounded) text.
 */
export function attributeValue(value: unknown): unknown {
  if (typeof value === "boolean") {
    return value;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : String(value);
  }
  if (typeof value === "string") {
    return value.slice(0, MAX_LOG_ATTRIBUTE_CHARS);
  }
  if (value === null || value === undefined) {
    return "";
  }
  if (typeof value === "object" && !(value instanceof Error)) {
    try {
      JSON.stringify(value);
      return value;
    } catch {
      // Circular or holds a bigint: fall through to text.
    }
  }
  return textOf(value).slice(0, MAX_LOG_ATTRIBUTE_CHARS);
}

function logAttributes(attributes: LogAttributes | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!attributes) {
    return out;
  }
  let count = 0;
  for (const [key, value] of Object.entries(attributes)) {
    const name = String(key || "").trim();
    if (!name) {
      continue;
    }
    if (count >= MAX_LOG_ATTRIBUTES) {
      break;
    }
    out[name] = attributeValue(value);
    count++;
  }
  return out;
}

function textOf(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  if (value instanceof Error) {
    return `${value.name}: ${value.message}`;
  }
  if (typeof value === "object" && value !== null) {
    try {
      const json = JSON.stringify(value);
      if (json !== undefined) {
        return json;
      }
    } catch {
      // Not serialisable.
    }
  }
  try {
    return String(value);
  } catch {
    return "<unprintable>";
  }
}

// ── logger ──────────────────────────────────────────────────────────────────

/** The SDK's logger: `logger.info("order {id} paid", { id: 42 })`. */
export type ApiLensLogger = {
  readonly [L in LogLevel]: (message: string, attributes?: LogAttributes) => void;
} & {
  /** A logger whose logs carry `name` as their logger name. */
  child(name: string): ApiLensLogger;
};

const PLACEHOLDER = /\{([A-Za-z_][\w.-]*)\}/g;

/**
 * `message` with each `{name}` it holds filled from `attributes`, and the
 * template when anything was filled. A placeholder without a value stays.
 */
export function fillTemplate(message: string, attributes: LogAttributes | undefined): { message: string; template: string } {
  if (!attributes || !message.includes("{")) {
    return { message, template: "" };
  }
  let filled = false;
  const out = message.replace(PLACEHOLDER, (whole, key: string) => {
    if (!Object.prototype.hasOwnProperty.call(attributes, key)) {
      return whole;
    }
    filled = true;
    return textOf(attributes[key]);
  });
  return filled ? { message: out, template: message } : { message, template: "" };
}

/** A logger named `name` (the logger name shown with each log). */
export function createLogger(name: string = DEFAULT_LOGGER_NAME): ApiLensLogger {
  const loggerName = String(name || DEFAULT_LOGGER_NAME);
  const at =
    (level: LogLevel) =>
    (message: string, attributes?: LogAttributes): void => {
      if (!takingClient(level)) {
        return;
      }
      let error: unknown;
      let fields = attributes;
      if (attributes) {
        const errorKey = Object.keys(attributes).find((k) => attributes[k] instanceof Error);
        if (errorKey !== undefined) {
          error = attributes[errorKey];
          fields = { ...attributes };
          delete fields[errorKey];
        }
      }
      const { message: text, template } = fillTemplate(String(message ?? ""), attributes);
      shipLog({ level, message: text, template, attributes: fields, error, loggerName, origin: "manual.logger" });
    };
  return {
    trace: at("trace"),
    debug: at("debug"),
    info: at("info"),
    warn: at("warn"),
    error: at("error"),
    fatal: at("fatal"),
    child: (child: string) => createLogger(child),
  };
}

/** The default logger (logger name `app`). */
export const logger: ApiLensLogger = createLogger();

// ── console ─────────────────────────────────────────────────────────────────

type ConsoleMethod = "error" | "warn" | "info" | "log" | "debug" | "trace";

const CONSOLE_LEVELS: ReadonlyArray<readonly [ConsoleMethod, LogLevel]> = [
  ["error", "error"],
  ["warn", "warn"],
  ["info", "info"],
  ["log", "info"],
  ["debug", "debug"],
  ["trace", "trace"],
];

const consoleOriginals = state.consoleOriginals;

/**
 * Wrap `console.*` once per process so the calls are also shipped (they
 * print first, unchanged). The client's `captureConsole` and `captureLogs`
 * decide per call, so a client without `captureConsole` ships nothing.
 */
export function installConsoleCapture(): void {
  if (consoleOriginals.size > 0 || typeof console === "undefined") {
    return;
  }
  const target = console as unknown as Record<ConsoleMethod, unknown>;
  for (const [method, level] of CONSOLE_LEVELS) {
    const original = target[method];
    if (typeof original !== "function") {
      continue;
    }
    const print = original as (...args: unknown[]) => void;
    consoleOriginals.set(method, print);
    target[method] = function apilensConsole(this: unknown, ...args: unknown[]): void {
      print.apply(this, args);
      const client = takingClient(level);
      if (client?.config.captureConsole) {
        shipLog({ ...consoleLog(args), level, loggerName: "console", origin: "auto.log.console" });
      }
    };
  }
}

/** Put back the `console` methods `installConsoleCapture` wrapped. */
export function uninstallConsoleCapture(): void {
  const target = console as unknown as Record<ConsoleMethod, unknown>;
  for (const [method, original] of consoleOriginals) {
    target[method] = original;
  }
  consoleOriginals.clear();
}

/** Message, template, parameters and error of one `console` call. */
export function consoleLog(args: unknown[]): Pick<AppLog, "message" | "template" | "attributes" | "error"> {
  const error = args.find((a) => a instanceof Error);
  const first = args[0];
  if (typeof first === "string" && args.length > 1 && /%[sdifjoOc]/.test(first)) {
    const attributes: LogAttributes = {};
    let next = 1;
    const message = first.replace(/%([sdifjoOc%])/g, (whole, spec: string) => {
      if (spec === "%") {
        return "%";
      }
      if (next >= args.length) {
        return whole;
      }
      const value = args[next];
      attributes[`message.parameter.${next - 1}`] = attributeValue(value);
      next++;
      return formatSpec(spec, value);
    });
    const rest = args.slice(next).map(textOf);
    return { message: [message, ...rest].join(" "), template: first, attributes, error };
  }
  return { message: args.map(textOf).join(" "), error };
}

function formatSpec(spec: string, value: unknown): string {
  switch (spec) {
    case "d":
    case "i":
      return typeof value === "bigint" ? `${value}n` : String(spec === "i" ? Math.trunc(Number(value)) : Number(value));
    case "f":
      return String(Number(value));
    case "c":
      return "";
    case "s":
      return typeof value === "string" ? value : textOf(value);
    default:
      return textOf(value);
  }
}

// ── pino / bunyan / winston ─────────────────────────────────────────────────

/** A minimal writable: what pino, bunyan and winston's Stream transport call. */
export type LogStream = { write(chunk: unknown, encoding?: unknown, callback?: unknown): boolean };

// Fields of a JSON log line that describe the line itself, not the app's data.
const LINE_FIELDS = new Set(["level", "time", "timestamp", "msg", "message", "pid", "hostname", "v", "name", "err", "error"]);

const NAMED_LEVELS: Readonly<Record<string, LogLevel>> = {
  trace: "trace",
  silly: "trace",
  debug: "debug",
  verbose: "debug",
  http: "info",
  info: "info",
  notice: "info",
  warn: "warn",
  warning: "warn",
  error: "error",
  crit: "fatal",
  critical: "fatal",
  alert: "fatal",
  emerg: "fatal",
  fatal: "fatal",
};

/** pino / bunyan numeric levels (10 trace … 60 fatal). */
function numericLevel(n: number): LogLevel {
  if (n >= 60) return "fatal";
  if (n >= 50) return "error";
  if (n >= 40) return "warn";
  if (n >= 30) return "info";
  if (n >= 20) return "debug";
  return "trace";
}

/**
 * A stream that ships each JSON log line written to it: pino
 * (`pino.multistream([{ stream: process.stdout }, { stream: logStream() }])`),
 * bunyan, or winston (`new winston.transports.Stream({ stream: logStream() })`
 * with the `json` format). A line that is not JSON is shipped as an INFO
 * message. pino transports that run in a worker thread lose the request's
 * trace: write to this stream from the main thread.
 */
export function logStream(options: { loggerName?: string } = {}): LogStream {
  const decoder = typeof TextDecoder === "function" ? new TextDecoder() : undefined;
  const handle = (chunk: unknown): void => {
    const text =
      typeof chunk === "string" ? chunk : chunk instanceof Uint8Array && decoder ? decoder.decode(chunk) : String(chunk ?? "");
    for (const line of text.split("\n")) {
      if (line.trim()) {
        shipLine(line, options.loggerName);
      }
    }
  };
  const stream = builtin<typeof import("node:stream")>("stream");
  if (stream?.Writable) {
    return new stream.Writable({
      decodeStrings: false,
      write(chunk: unknown, _encoding: unknown, callback: (error?: Error | null) => void) {
        handle(chunk);
        callback();
      },
    });
  }
  return {
    write(chunk: unknown, encoding?: unknown, callback?: unknown): boolean {
      handle(chunk);
      const done = typeof encoding === "function" ? encoding : callback;
      if (typeof done === "function") {
        done();
      }
      return true;
    },
  };
}

/** Ship one JSON (or plain) log line. */
export function shipLine(line: string, loggerName?: string): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    parsed = undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    shipLog({ level: "info", message: line.trim(), loggerName: loggerName || "stream", origin: "auto.log.stream" });
    return;
  }
  const rec = parsed as Record<string, unknown>;
  const numeric = typeof rec.level === "number";
  const level = numeric
    ? numericLevel(rec.level as number)
    : (NAMED_LEVELS[String(rec.level ?? "").trim().toLowerCase()] ?? "info");
  if (!takingClient(level)) {
    return;
  }
  const attributes: LogAttributes = {};
  for (const [key, value] of Object.entries(rec)) {
    if (!LINE_FIELDS.has(key)) {
      attributes[key] = value;
    }
  }
  const time = rec.time ?? rec.timestamp;
  const timestamp = typeof time === "number" || typeof time === "string" ? new Date(time) : undefined;
  shipLog({
    level,
    message: textOf(rec.msg ?? rec.message ?? ""),
    attributes,
    error: lineError(rec.err ?? rec.error),
    loggerName: loggerName || (typeof rec.name === "string" && rec.name) || (numeric ? "pino" : "winston"),
    origin: numeric ? "auto.log.pino" : "auto.log.winston",
    timestamp,
  });
}

/** An `Error` rebuilt from a serialised one (`{ type, message, stack }`). */
function lineError(value: unknown): Error | undefined {
  if (typeof value !== "object" || value === null) {
    return undefined;
  }
  const v = value as Record<string, unknown>;
  if (typeof v.stack !== "string" && typeof v.message !== "string") {
    return undefined;
  }
  const error = new Error(String(v.message ?? ""));
  error.name = String(v.type ?? v.name ?? "Error");
  if (typeof v.stack === "string") {
    error.stack = v.stack;
  }
  return error;
}
