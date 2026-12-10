/**
 * Request sampling. Port of the Python SDK's sampling semantics.
 *
 * Sampling only ever drops request DETAIL (headers and bodies, and spans and
 * logs once the SDK emits them). A sampled-out request still sends its base
 * record (method, path, status, latency, sizes, consumer) with
 * `sampled: false`, because records double as metrics: traffic counts, error
 * rates and latency percentiles are derived from them, so sampling never
 * changes metrics.
 *
 * The decision is made in up to three steps:
 *
 * 1. `sampleOnRequest(info)` runs when the request arrives, before any
 *    response body is buffered. `true` / `false` is final, a number is a
 *    probability in [0, 1], `undefined` / `null` falls back to `sampleRate`.
 * 2. `sampleRate` (default 1) is the probability used when there is no
 *    request callback or it returned `undefined`.
 * 3. `sampleOnResponse(info)` runs after the response, with the status code
 *    and latency. Same return values; `undefined` keeps the prior decision.
 *    It can drop a sampled-in request but never resurrect one that was
 *    sampled out at request time (its body was never buffered).
 *
 * A callback that throws is logged once and treated as `undefined`; the
 * error never reaches the request handler.
 *
 * Errors are never sampled: the capture core keeps a request whose handler
 * threw or that answered 5xx whatever these steps decided (see `capture.ts`).
 *
 * Every probability is decided from the trace id, not a random draw (ADR
 * 0018): `traceSampled(traceId, rate)` is the same function in every SDK, so
 * services at the same rate keep the same traces and a lower rate keeps a
 * subset. The service that starts a trace passes its rate on in
 * `tracestate: apilens=r:<rate>`; a service that receives it decides with
 * that rate in place of its `sampleRate`. The remote policy's rate caps
 * whichever rate applies, in the same single decision.
 */

import type { Logger } from "./types.js";

/** What a sampling callback may return. */
export type SampleDecision = boolean | number | null | undefined;

/** Request-stage view passed to `sampleOnRequest`. */
export type SampleRequestInfo = {
  readonly method: string;
  /** Request path as received, without the query string. */
  readonly path: string;
  /** Raw query string without the leading `?` (empty when none). */
  readonly query: string;
  readonly userAgent: string;
  /** Incoming request headers, lower-cased names. Do not mutate. */
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
  readonly clientIp: string;
};

/** Response-stage view passed to `sampleOnResponse`. */
export type SampleResponseInfo = {
  readonly method: string;
  /** Route template used as the endpoint (e.g. `/orders/:id`). */
  readonly route: string;
  /** Request path as received, without the query string. */
  readonly rawPath: string;
  readonly statusCode: number;
  readonly responseTimeMs: number;
  readonly consumerId: string;
  readonly consumerName: string;
  readonly consumerGroup: string;
  /** The decision so far (always true: sampled-out requests stay out). */
  readonly sampled: boolean;
};

export type SampleOnRequest = (info: SampleRequestInfo) => SampleDecision;
export type SampleOnResponse = (info: SampleResponseInfo) => SampleDecision;

export type SamplerOptions = {
  /** Probability in [0, 1] that a request keeps its detail (default 1). */
  sampleRate?: number;
  sampleOnRequest?: SampleOnRequest;
  sampleOnResponse?: SampleOnResponse;
  logger?: Logger;
  /**
   * Uniform [0, 1) source, used only for a request without a trace id (span
   * capture off and no incoming `traceparent`). Defaults to `Math.random`.
   */
  random?: () => number;
};

const TWO_POW_52 = 2 ** 52;
const TRACESTATE_KEY = "apilens";
const TRACESTATE_RATE = /^(?:[0-9]+\.?[0-9]*|\.[0-9]+)(?:[eE][-+]?[0-9]+)?$/;
/** W3C: a `tracestate` holds at most 32 members. */
const MAX_TRACESTATE_MEMBERS = 32;

/**
 * The trace-consistent sampling decision (ADR 0018), the same in every SDK:
 * `R` is the last 13 hex digits of the trace id (52 bits, exact in a
 * double), and the trace is kept when `R < rate * 2^52`. A rate of 1 or more
 * always keeps, 0 or less (or NaN) never does.
 */
export function traceSampled(traceId: string, rate: number): boolean {
  if (rate >= 1) {
    return true;
  }
  if (!(rate > 0)) {
    return false;
  }
  return parseInt(String(traceId).slice(-13), 16) < rate * TWO_POW_52;
}

/**
 * The rate of the `apilens=r:<rate>` member of an incoming `tracestate`
 * header, or undefined when there is none or it is not a finite number in
 * [0, 1] (the local rate then decides).
 */
export function parseTracestateRate(header: string | string[] | null | undefined): number | undefined {
  const value = Array.isArray(header) ? header.join(",") : header;
  if (!value) {
    return undefined;
  }
  for (const part of String(value).split(",")) {
    const member = part.trim();
    const eq = member.indexOf("=");
    if (eq === -1 || member.slice(0, eq) !== TRACESTATE_KEY) {
      continue;
    }
    // The first apilens member is the one that counts.
    const text = member.slice(eq + 1);
    if (!text.startsWith("r:") || !TRACESTATE_RATE.test(text.slice(2))) {
      return undefined;
    }
    const rate = Number(text.slice(2));
    return Number.isFinite(rate) && rate >= 0 && rate <= 1 ? rate : undefined;
  }
  return undefined;
}

/** A rate as sent in `tracestate`: at most 6 decimals, no trailing zeros, no exponent. */
export function formatSampleRate(rate: number): string {
  const clamped = Number.isFinite(rate) ? Math.min(Math.max(rate, 0), 1) : 1;
  return clamped.toFixed(6).replace(/\.?0+$/, "");
}

/**
 * The `tracestate` value to send for `rate`: `apilens=r:<rate>` first, then
 * the members of `existing` in order, without any `apilens` member.
 */
export function buildTracestate(rate: number, existing?: string | string[] | null): string {
  const value = Array.isArray(existing) ? existing.join(",") : existing;
  const others = String(value || "")
    .split(",")
    .map((part) => part.trim())
    .filter((member) => {
      const eq = member.indexOf("=");
      return member !== "" && (eq === -1 ? member : member.slice(0, eq)) !== TRACESTATE_KEY;
    })
    .slice(0, MAX_TRACESTATE_MEMBERS - 1);
  return [`${TRACESTATE_KEY}=r:${formatSampleRate(rate)}`, ...others].join(",");
}

/** What decides a request's detail when it arrives; see `Sampler.decideAtStart`. */
export type SampleContext = {
  /** The request's trace id. Without one the draw is random. */
  traceId?: string;
  /** The rate of an incoming `tracestate: apilens=r:<rate>`; replaces `sampleRate`. */
  incomingRate?: number;
  /** The remote policy's `sample_rate` (default 1). It only narrows. */
  remoteRate?: number;
};

/** A sampling decision and the probability it was made at. */
export type SampleOutcome = {
  sampled: boolean;
  /**
   * The probability that this request's detail is kept: what its spans carry
   * as `sample_rate`. 1 when a callback's own `true` / `false` decided.
   */
  rate: number;
};

/** The request-stage outcome, with the rate to pass on downstream. */
export type SampleStart = SampleOutcome & {
  /**
   * The trace's rate (the incoming one, else `sampleRate`), before the
   * remote cap: what outbound calls carry in `tracestate`.
   */
  traceRate: number;
};

function clampRate(value: number): number {
  return Math.min(Math.max(value, 0), 1);
}

/**
 * Validate a sample rate: a finite number in [0, 1]. `undefined` means 1.
 * Throws a `RangeError` otherwise, so misconfiguration fails at startup.
 */
export function validateSampleRate(value: unknown): number {
  if (value === undefined || value === null) {
    return 1;
  }
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new RangeError(`sampleRate must be a number between 0 and 1, got ${String(value)}`);
  }
  return value;
}

export class Sampler {
  readonly sampleRate: number;
  private readonly onRequest?: SampleOnRequest;
  private readonly onResponse?: SampleOnResponse;
  private readonly logger?: Logger;
  private readonly random: () => number;
  private loggedRequestError = false;
  private loggedResponseError = false;

  constructor(options: SamplerOptions = {}) {
    this.sampleRate = validateSampleRate(options.sampleRate);
    if (options.sampleOnRequest !== undefined && typeof options.sampleOnRequest !== "function") {
      throw new TypeError("sampleOnRequest must be a function");
    }
    if (options.sampleOnResponse !== undefined && typeof options.sampleOnResponse !== "function") {
      throw new TypeError("sampleOnResponse must be a function");
    }
    this.onRequest = options.sampleOnRequest;
    this.onResponse = options.sampleOnResponse;
    this.logger = options.logger;
    this.random = options.random || Math.random;
  }

  /**
   * Request-stage decision. `info` is built lazily, only for a callback.
   * With `traceId` the decision is a function of it; without, a random draw.
   */
  decideRequest(info: () => SampleRequestInfo, traceId?: string): boolean {
    return this.decideAtStart(info, { traceId }).sampled;
  }

  /**
   * Request-stage decision with its rate. The one draw covers the local (or
   * incoming) rate and the remote cap: the rate used is
   * `min(rate, remoteRate)`.
   *
   * - `sampleOnRequest` returning `false` drops the request (rate 1).
   * - `true` keeps it (rate 1), unless the remote rate is below 1: the
   *   remote policy still narrows, and the rate is then the remote one.
   * - A number is the rate for this request, in place of `sampleRate` and
   *   of an incoming rate.
   */
  decideAtStart(info: () => SampleRequestInfo, context: SampleContext = {}): SampleStart {
    const remote = context.remoteRate;
    const remoteRate = typeof remote === "number" && !Number.isNaN(remote) ? clampRate(remote) : 1;
    const incoming = context.incomingRate;
    const traceRate =
      typeof incoming === "number" && Number.isFinite(incoming) ? clampRate(incoming) : this.sampleRate;
    let decision: SampleDecision;
    if (this.onRequest) {
      try {
        decision = this.onRequest(info());
      } catch (error) {
        if (!this.loggedRequestError) {
          this.loggedRequestError = true;
          this.logger?.warn?.("API Lens sampleOnRequest threw; treating it as undefined", error);
        }
        decision = undefined;
      }
    }
    if (decision === false) {
      return { sampled: false, rate: 1, traceRate };
    }
    let rate: number;
    if (decision === true) {
      rate = remoteRate;
    } else if (typeof decision === "number" && !Number.isNaN(decision)) {
      rate = Math.min(clampRate(decision), remoteRate);
    } else {
      rate = Math.min(traceRate, remoteRate);
    }
    return { sampled: this.keeps(context.traceId, rate), rate, traceRate };
  }

  /**
   * Response-stage decision. A request already sampled out stays out and the
   * callback is not called.
   */
  decideResponse(prior: boolean, info: () => SampleResponseInfo, traceId?: string): boolean {
    return this.decideAtEnd({ sampled: prior, rate: 1 }, info, traceId).sampled;
  }

  /**
   * Response-stage decision with its rate. `true` and `undefined` keep the
   * prior outcome and its rate; `false` drops; a number `p` keeps the
   * request when its trace is kept at `min(prior rate, p)`.
   */
  decideAtEnd(prior: SampleOutcome, info: () => SampleResponseInfo, traceId?: string): SampleOutcome {
    if (!prior.sampled || !this.onResponse) {
      return prior;
    }
    let decision: SampleDecision;
    try {
      decision = this.onResponse(info());
    } catch (error) {
      if (!this.loggedResponseError) {
        this.loggedResponseError = true;
        this.logger?.warn?.("API Lens sampleOnResponse threw; treating it as undefined", error);
      }
      decision = undefined;
    }
    if (decision === false) {
      return { sampled: false, rate: prior.rate };
    }
    if (typeof decision === "number" && !Number.isNaN(decision)) {
      const p = clampRate(decision);
      if (traceId) {
        // Same trace id as the request stage: the thresholds nest.
        const rate = Math.min(prior.rate, p);
        return { sampled: traceSampled(traceId, rate), rate };
      }
      // No trace id: an independent draw on top of the request stage's.
      return { sampled: this.keeps(undefined, p), rate: prior.rate * p };
    }
    return prior;
  }

  private keeps(traceId: string | undefined, rate: number): boolean {
    if (rate >= 1) {
      return true;
    }
    if (!(rate > 0)) {
      return false;
    }
    return traceId ? traceSampled(traceId, rate) : this.random() < rate;
  }
}
