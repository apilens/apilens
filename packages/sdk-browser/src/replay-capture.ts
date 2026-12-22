import { cut, patch, safeString } from "./util";

/**
 * What a recording carries besides the DOM (ADR 0022): the person's clicks,
 * and, when the app turns them on, console output and the details of calls to
 * listed URLs. Each is a custom event in the recorder's stream.
 */

export const CLICK_TAG = "apilens.click";
export const CONSOLE_TAG = "apilens.console";
export const NETWORK_TAG = "apilens.network";

export type ConsoleLevel = "log" | "info" | "warn" | "error" | "debug";
const LEVELS: ConsoleLevel[] = ["log", "info", "warn", "error", "debug"];

export interface CaptureOptions {
  /** Default true: each click is recorded with the element it landed on. */
  clicks?: boolean;
  /** Default false. True records every level; a list picks them. Console output is not masked. */
  console?: boolean | ConsoleLevel[];
  /**
   * Calls to these URLs are recorded with headers and bodies. A string matches
   * an origin or a URL prefix on a path boundary; a RegExp is tested against
   * the full URL. Default none: not even the page's own origin.
   */
  networkDetailUrls?: Array<string | RegExp>;
  /** Default true: text bodies of those calls are recorded, secrets redacted, cut at 10 KiB. */
  networkBodies?: boolean;
  /** More request headers to record besides content-type, content-length and accept. Credentials never are. */
  networkRequestHeaders?: string[];
  /** More response headers to record. */
  networkResponseHeaders?: string[];
  /** More body field names whose values are replaced by `[redacted]`. */
  redactBodyFields?: Array<string | RegExp>;
}

/** What the capture needs to know about masking. */
export interface CaptureContext {
  /** Whether the element's text may be recorded as it is. */
  readable(el: Element): boolean;
  /** Masks what the app's patterns match. Runs before a text is cut, so that no match is cut in two. */
  scrub?(text: string): string;
  /** The recorder's id of the element, for the player to find it again. */
  nodeId?(el: Element): number | undefined;
  emit(tag: string, payload: unknown): void;
  debug(...args: unknown[]): void;
}

const MESSAGE_MAX = 1000;
/** Console messages per window. */
export const CONSOLE_MAX = 100;
const CONSOLE_WINDOW_MS = 5000;
/** What is kept of a body. */
export const BODY_MAX_CHARS = 10 * 1024;
/** A body larger than this is not read at all. */
const READ_MAX_BYTES = 256 * 1024;
const READ_MAX_MS = 3000;
export const REDACTED = "[redacted]";

const CLICKABLE = "button,a,input,select,textarea,summary,label,[role],[data-testid]";
const CREDENTIAL_HEADER = /^(authorization|cookie|set-cookie)$|token|secret|password|key|auth|session|csrf/i;
const BASE_HEADERS = ["content-type", "content-length", "accept"];
const SECRET_FIELD = /pass(word|wd)?|secret|token|authorization|api[-_]?key|card|cvv|cvc|ssn|credential/i;
const TEXTUAL = /json|^text\/|xml|x-www-form-urlencoded/i;
const STREAMED = /event-stream/i;

const noop = (): void => {};
const same = (text: string): string => text;
const collapse = (s: string): string => s.replace(/\s+/g, " ").trim();

// ---- clicks ----------------------------------------------------------------

export interface ClickPayload {
  selector: string;
  tag: string;
  id?: string;
  classes?: string[];
  role?: string;
  testid?: string;
  label?: string;
  text?: string;
  /** The recorder's id of the element. */
  node_id?: number;
}

/** The element a click is about: the nearest control above the target, or the target. */
export function describeClick(
  target: Element,
  readable: (el: Element) => boolean,
  nodeId?: (el: Element) => number | undefined,
  scrub: (text: string) => string = same,
): ClickPayload {
  const el = (typeof target.closest === "function" && target.closest(CLICKABLE)) || target;
  const attr = (name: string): string => cut(el.getAttribute(name) || "", 64);
  const tag = el.tagName.toLowerCase();
  const id = attr("id");
  const classes = (el.getAttribute("class") || "")
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 5)
    .map((c) => cut(c, 64));
  const testid = attr("data-testid");
  const role = attr("role");
  const out: ClickPayload = {
    selector: testid
      ? tag + '[data-testid="' + testid + '"]'
      : tag + (id ? "#" + id : "") + classes.slice(0, 3).map((c) => "." + c).join(""),
    tag,
  };
  if (id) out.id = id;
  if (classes.length) out.classes = classes;
  if (role) out.role = role;
  if (testid) out.testid = testid;
  const node = nodeId && nodeId(el);
  if (node) out.node_id = node;
  if (readable(el)) {
    const label = cut(scrub(collapse(el.getAttribute("aria-label") || el.getAttribute("title") || "")), 80);
    if (label) out.label = label;
    // A form control's text is its value or its options: never recorded here.
    if (!/^(input|select|textarea)$/.test(tag)) {
      const text = cut(scrub(collapse(el.textContent || "")), 80);
      if (text) out.text = text;
    }
  }
  return out;
}

// ---- console ---------------------------------------------------------------

export function consoleMessage(args: unknown[], scrub: (text: string) => string = same): string {
  return cut(
    scrub(args.map((a) => (a instanceof Error ? a.name + ": " + a.message : safeString(a))).join(" ")),
    MESSAGE_MAX,
  );
}

// ---- network ---------------------------------------------------------------

export interface NetworkPart {
  headers: Record<string, string>;
  body?: string;
  /** Characters of the body before it was cut. */
  size?: number;
  truncated?: boolean;
}

export interface NetworkPayload {
  method: string;
  /** Origin and path. */
  url: string;
  /** 0 when the call got no response. */
  status: number;
  /** Epoch milliseconds. */
  started_at: number;
  duration_ms: number;
  request: NetworkPart;
  response: NetworkPart;
}

type Secret = (name: string) => boolean;

function redact(value: unknown, secret: Secret, scrub: (text: string) => string, depth: number): unknown {
  if (typeof value === "string") return scrub(value);
  if (!value || typeof value !== "object" || depth > 32) return value;
  if (Array.isArray(value)) return value.map((v) => redact(v, secret, scrub, depth + 1));
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    out[key] = secret(key) ? REDACTED : redact((value as Record<string, unknown>)[key], secret, scrub, depth + 1);
  }
  return out;
}

/**
 * A body as it may be recorded: secrets replaced in JSON and form bodies, then
 * cut. Nothing for a format that is not text, and for JSON that does not
 * parse (its fields cannot be told apart, so it is not kept).
 */
export function recordBody(
  text: string,
  type: string,
  secret: Secret,
  scrub: (text: string) => string = same,
): Pick<NetworkPart, "body" | "size" | "truncated"> {
  let body: string | undefined;
  if (STREAMED.test(type) || (type && !TEXTUAL.test(type))) return {};
  if (/json/i.test(type) || (!type && /^\s*[[{]/.test(text))) {
    try {
      body = JSON.stringify(redact(JSON.parse(text), secret, scrub, 0));
    } catch {
      if (type) return { size: text.length };
      body = scrub(text);
    }
  } else if (/x-www-form-urlencoded/i.test(type)) {
    const out = new URLSearchParams();
    new URLSearchParams(text).forEach((v, k) => out.append(k, secret(k) ? REDACTED : scrub(v)));
    body = out.toString();
  } else {
    body = scrub(text);
  }
  const part: Pick<NetworkPart, "body" | "size" | "truncated"> = { body: cut(body, BODY_MAX_CHARS), size: body.length };
  if (body.length > BODY_MAX_CHARS) part.truncated = true;
  return part;
}

function pickHeaders(all: Record<string, string>, more: string[] | undefined, scrub: (text: string) => string = same): Record<string, string> {
  const want = BASE_HEADERS.concat((more || []).map((h) => String(h).toLowerCase()));
  const out: Record<string, string> = {};
  for (const name of want) {
    if (name in all && !CREDENTIAL_HEADER.test(name)) out[name] = cut(scrub(all[name]), 512);
  }
  return out;
}

function headerMap(init: HeadersInit | Headers | undefined | null): Record<string, string> {
  const out: Record<string, string> = {};
  try {
    if (init) new Headers(init).forEach((value, name) => (out[name.toLowerCase()] = value));
  } catch {
    // not headers: none
  }
  return out;
}

/** The text of a response read from a clone, or nothing when it is too large, too slow or unreadable. */
function readResponse(res: Response): Promise<string | undefined> {
  try {
    const clone = res.clone();
    const body = clone.body;
    if (!body || typeof body.getReader !== "function") {
      return Promise.race([
        clone.text().then((t) => (t.length > READ_MAX_BYTES ? undefined : t)),
        new Promise<undefined>((resolve) => setTimeout(resolve, READ_MAX_MS)),
      ]).catch(() => undefined);
    }
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let text = "";
    let bytes = 0;
    let over = false;
    const stop = (): void => {
      over = true;
      clearTimeout(timer);
      void reader.cancel().catch(noop);
    };
    const timer = setTimeout(stop, READ_MAX_MS);
    const step = (): Promise<string | undefined> =>
      reader.read().then(({ done, value }) => {
        if (over) return undefined;
        if (done) {
          clearTimeout(timer);
          return text + decoder.decode();
        }
        bytes += value.byteLength;
        if (bytes > READ_MAX_BYTES) {
          stop();
          return undefined;
        }
        text += decoder.decode(value, { stream: true });
        return step();
      });
    return step().catch(() => {
      clearTimeout(timer);
      return undefined;
    });
  } catch {
    return Promise.resolve(undefined);
  }
}

// ---- wiring ----------------------------------------------------------------

/**
 * Starts capturing for one recording. The returned function removes every
 * listener and patch; a patch someone else has since wrapped stays in place
 * but records nothing more.
 */
export function capture(o: CaptureOptions, ctx: CaptureContext): () => void {
  let alive = true;
  const undo: Array<() => void> = [];
  const safe =
    <A extends unknown[]>(fn: (...args: A) => void) =>
    (...args: A): void => {
      if (!alive) return;
      try {
        fn(...args);
      } catch (err) {
        ctx.debug(err);
      }
    };

  if (o.clicks !== false) {
    const onClick = safe((event: Event) => {
      const target = event.target as Element | null;
      if (target && target.nodeType === 1) ctx.emit(CLICK_TAG, describeClick(target, ctx.readable, ctx.nodeId, ctx.scrub));
    });
    document.addEventListener("click", onClick, true);
    undo.push(() => document.removeEventListener("click", onClick, true));
  }

  const levels = o.console === true ? LEVELS : Array.isArray(o.console) ? LEVELS.filter((l) => (o.console as string[]).indexOf(l) >= 0) : [];
  if (levels.length && typeof console !== "undefined") {
    let windowStart = 0;
    let count = 0;
    let busy = false;
    const onMessage = safe((level: ConsoleLevel, args: unknown[]) => {
      // The SDK's own debug output, and anything logged while a message is being recorded.
      if (busy || args[0] === "[apilens]") return;
      const now = Date.now();
      if (now - windowStart >= CONSOLE_WINDOW_MS) {
        windowStart = now;
        count = 0;
      }
      if (++count > CONSOLE_MAX) return;
      busy = true;
      try {
        ctx.emit(CONSOLE_TAG, { level, message: consoleMessage(args, ctx.scrub) });
      } finally {
        busy = false;
      }
    });
    for (const level of levels) {
      if (typeof console[level] !== "function") continue;
      undo.push(
        patch(console, level, (original) => {
          return function (this: unknown, ...args: unknown[]) {
            onMessage(level, args);
            return original.apply(this, args);
          } as Console[typeof level];
        }),
      );
    }
  }

  const urls = o.networkDetailUrls || [];
  if (urls.length) {
    const bodies = o.networkBodies !== false;
    const extra = (o.redactBodyFields || []).map((f) => (typeof f === "string" ? f.toLowerCase() : f));
    const secret: Secret = (name) =>
      SECRET_FIELD.test(name) || extra.some((f) => (typeof f === "string" ? name.toLowerCase() === f : f.test(name)));
    const listed = (url: URL): boolean => {
      const path = url.origin + url.pathname + "/";
      return urls.some((t) => (typeof t === "string" ? path.indexOf(t.replace(/\/+$/, "") + "/") === 0 : t.test(url.href)));
    };
    const parse = (raw: string): URL | undefined => {
      try {
        const url = new URL(raw, location.href);
        return /^https?:$/.test(url.protocol) && listed(url) ? url : undefined;
      } catch {
        return undefined;
      }
    };
    const isForm = (body: unknown): boolean => typeof URLSearchParams !== "undefined" && body instanceof URLSearchParams;
    const textOf = (body: unknown): string | undefined =>
      typeof body === "string" ? body : isForm(body) ? (body as URLSearchParams).toString() : undefined;
    /** The content type a body has when no header names one. */
    const impliedType = (body: unknown): string => (isForm(body) ? "application/x-www-form-urlencoded" : "");
    const part = (all: Record<string, string>, more: string[] | undefined, text: string | undefined, fallbackType = ""): NetworkPart => {
      const out: NetworkPart = { headers: pickHeaders(all, more, ctx.scrub) };
      if (bodies && text !== undefined) Object.assign(out, recordBody(text, all["content-type"] || fallbackType, secret, ctx.scrub));
      return out;
    };
    const report = safe((method: string, url: URL, status: number, startedAt: number, request: NetworkPart, response: NetworkPart) => {
      const payload: NetworkPayload = {
        method: method.toUpperCase(),
        url: url.origin + url.pathname,
        status,
        started_at: startedAt,
        duration_ms: Math.max(0, Date.now() - startedAt),
        request,
        response,
      };
      ctx.emit(NETWORK_TAG, payload);
    });

    if (typeof window.fetch === "function") {
      undo.push(
        patch(window, "fetch", (original) => {
          return function (this: unknown, input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
            const args = arguments as unknown as Parameters<typeof fetch>;
            let done: ((res: Response | undefined) => void) | undefined;
            try {
              const request = typeof Request !== "undefined" && input instanceof Request ? input : undefined;
              const url = alive ? parse(request ? request.url : String(input)) : undefined;
              if (url) {
                const startedAt = Date.now();
                const method = (init && init.method) || (request && request.method) || "GET";
                const headers = headerMap((init && init.headers) || (request && request.headers));
                const given = textOf(init && init.body);
                const implied = impliedType(init && init.body);
                // A Request's own body is read from a clone, before fetch takes it.
                const body: Promise<string | undefined> =
                  given !== undefined || (init && init.body) || !request || !bodies || /^(GET|HEAD)$/i.test(method)
                    ? Promise.resolve(given)
                    : request
                        .clone()
                        .text()
                        .then(
                          (t) => (t && t.length <= READ_MAX_BYTES ? t : undefined),
                          () => undefined,
                        );
                done = (res) => {
                  const responseHeaders = res ? headerMap(res.headers) : {};
                  const length = Number(responseHeaders["content-length"]);
                  const type = responseHeaders["content-type"] || "";
                  const readable = !!res && bodies && TEXTUAL.test(type) && !STREAMED.test(type) && !(length > READ_MAX_BYTES);
                  void Promise.all([body, readable ? readResponse(res!) : undefined]).then(([sent, received]) => {
                    report(
                      method,
                      url,
                      res ? res.status : 0,
                      startedAt,
                      part(headers, o.networkRequestHeaders, sent, implied),
                      part(responseHeaders, o.networkResponseHeaders, received),
                    );
                  }, ctx.debug);
                };
              }
            } catch (err) {
              ctx.debug(err);
              done = undefined;
            }
            const promise = original.apply(this as typeof globalThis, args);
            if (done) {
              const finish = done;
              try {
                promise.then(
                  (res) => finish(res),
                  () => finish(undefined),
                );
              } catch (err) {
                ctx.debug(err);
              }
            }
            return promise;
          } as typeof fetch;
        }),
      );
    }

    if (typeof XMLHttpRequest !== "undefined") {
      const proto = XMLHttpRequest.prototype;
      const calls = new WeakMap<XMLHttpRequest, { method: string; url: string; headers: Record<string, string> }>();
      undo.push(
        patch(proto, "open", (original) => {
          return function (this: XMLHttpRequest, method: string, url: string | URL) {
            try {
              calls.set(this, { method: String(method), url: String(url), headers: {} });
            } catch (err) {
              ctx.debug(err);
            }
            return original.apply(this, arguments as unknown as Parameters<XMLHttpRequest["open"]>);
          } as XMLHttpRequest["open"];
        }),
        patch(proto, "setRequestHeader", (original) => {
          return function (this: XMLHttpRequest, name: string, value: string) {
            try {
              const call = calls.get(this);
              if (call) call.headers[String(name).toLowerCase()] = String(value);
            } catch (err) {
              ctx.debug(err);
            }
            return original.apply(this, arguments as unknown as [string, string]);
          };
        }),
        patch(proto, "send", (original) => {
          return function (this: XMLHttpRequest, body?: Document | XMLHttpRequestBodyInit | null) {
            try {
              const call = calls.get(this);
              const url = call && alive ? parse(call.url) : undefined;
              if (call && url) {
                const startedAt = Date.now();
                const sent = textOf(body);
                this.addEventListener(
                  "loadend",
                  safe(() => {
                    const responseHeaders: Record<string, string> = {};
                    for (const line of (this.getAllResponseHeaders() || "").split(/\r?\n/)) {
                      const at = line.indexOf(":");
                      if (at > 0) responseHeaders[line.slice(0, at).trim().toLowerCase()] = line.slice(at + 1).trim();
                    }
                    let received: string | undefined;
                    if (this.responseType === "" || this.responseType === "text") received = this.responseText;
                    else if (this.responseType === "json" && this.response != null) received = JSON.stringify(this.response);
                    if (received !== undefined && received.length > READ_MAX_BYTES) received = undefined;
                    report(
                      call.method,
                      url,
                      this.status,
                      startedAt,
                      part(call.headers, o.networkRequestHeaders, sent, impliedType(body)),
                      part(responseHeaders, o.networkResponseHeaders, received, this.responseType === "json" ? "application/json" : ""),
                    );
                  }),
                  { once: true },
                );
              }
            } catch (err) {
              ctx.debug(err);
            }
            return original.apply(this, arguments as unknown as [Document | XMLHttpRequestBodyInit | null | undefined]);
          };
        }),
      );
    }
  }

  return () => {
    alive = false;
    for (const fn of undo.splice(0)) {
      try {
        fn();
      } catch (err) {
        ctx.debug(err);
      }
    }
  };
}
