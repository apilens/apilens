package ai.apilens;

import java.util.concurrent.ThreadLocalRandom;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.function.DoubleSupplier;
import java.util.function.Supplier;
import java.util.logging.Level;
import java.util.logging.Logger;

/**
 * Per-request sampling decision shared by the framework integrations.
 *
 * <p>Sampling decides whether a request's <em>detail</em> (headers, bodies, span, error log) is
 * kept. The framework filters keep every errored (thrown or 5xx) request regardless of this
 * decision. The base request record is always sent; a sampled-out record carries
 * {@code sampled=false}, so metrics derived from records never change.
 *
 * <p>The rate decision is deterministic in the trace id (ADR 0018, {@link #traceSampled}): every
 * service that sees the same trace at the same rate reaches the same verdict. Nothing here draws
 * a random number for a request that has a trace id.
 *
 * <p>Order: {@code sampleOnRequest} runs first. {@link SampleDecision#KEEP} / {@link
 * SampleDecision#DROP} / a probability settle the request stage; {@link SampleDecision#UNDECIDED}
 * falls back to the rate. When a {@code sampleOnResponse} callback is set, that rate decision is
 * deferred to the response stage so the response callback can still keep the request (e.g. keep
 * every error). {@code sampleOnResponse} never keeps a request the request stage dropped; {@link
 * SampleDecision#UNDECIDED} there keeps the prior decision. Callback exceptions and {@code null}
 * returns count as {@link SampleDecision#UNDECIDED}. A probability a callback answers is decided
 * the same deterministic way, with that probability as the rate.
 */
public final class Sampler {
  private static final Logger LOGGER = Logger.getLogger("apilens");
  /** 2^52: the trace id's last 13 hex digits are a number below this. */
  private static final double RANGE = 0x1p52;
  private static final int R_DIGITS = 13;

  /** Where a request stands after the request stage. */
  public enum State {
    /** Detail is kept unless {@code sampleOnResponse} drops it. */
    IN,
    /** Detail is dropped; final. */
    OUT,
    /** Undecided: {@code sampleOnResponse}, then the rate, decide at the response. */
    PENDING
  }

  /**
   * The outcome of the request stage.
   *
   * @param state where the request stands
   * @param callback what {@code sampleOnRequest} returned (UNDECIDED when unset or it failed)
   * @param traceId the trace id the decision was made on
   * @param rate the rate the request stage decided at, never above {@code cap}: {@code min(trace
   *     rate, cap)} by default, {@code min(p, cap)} when the callback answered a probability and
   *     {@code cap} when it answered KEEP
   * @param cap the remote policy's sample rate (1 when there is none); it only narrows
   */
  public record RequestDecision(State state, SampleDecision callback, String traceId, double rate, double cap) {
    /** A decision made without a remote cap. */
    public RequestDecision(State state, SampleDecision callback, String traceId, double rate) {
      this(state, callback, traceId, rate, 1.0);
    }

    /** A decision that carries no trace: only its {@code state} matters afterwards. */
    public RequestDecision(State state, SampleDecision callback) {
      this(state, callback, "", state == State.OUT ? 0.0 : 1.0, 1.0);
    }

    /** Whether the request body may still be needed (the request was not dropped). */
    public boolean mayKeep() {
      return state != State.OUT;
    }

    /** Whether {@code sampleOnRequest}'s own verdict settled the request stage. */
    public boolean decidedByCallback() {
      return callback != null && !callback.isUndecided();
    }
  }

  private final double sampleRate;
  private final RequestSampler onRequest;
  private final ResponseSampler onResponse;
  private final AtomicBoolean requestWarned = new AtomicBoolean();
  private final AtomicBoolean responseWarned = new AtomicBoolean();

  /**
   * @throws IllegalArgumentException when {@code sampleRate} is outside {@code [0.0, 1.0]}
   */
  public Sampler(double sampleRate, RequestSampler onRequest, ResponseSampler onResponse) {
    this.sampleRate = validateRate(sampleRate);
    this.onRequest = onRequest;
    this.onResponse = onResponse;
  }

  /**
   * @param random no longer used: the decision is deterministic in the trace id
   * @throws IllegalArgumentException when {@code sampleRate} is outside {@code [0.0, 1.0]}
   * @deprecated use {@link #Sampler(double, RequestSampler, ResponseSampler)}
   */
  @Deprecated
  public Sampler(
      double sampleRate,
      RequestSampler onRequest,
      ResponseSampler onResponse,
      DoubleSupplier random) {
    this(sampleRate, onRequest, onResponse);
  }

  /**
   * Returns {@code sampleRate} unchanged when it is in {@code [0.0, 1.0]}.
   *
   * @throws IllegalArgumentException otherwise (including NaN)
   */
  public static double validateRate(double sampleRate) {
    if (!(sampleRate >= 0.0 && sampleRate <= 1.0)) {
      throw new IllegalArgumentException("sampleRate must be between 0.0 and 1.0, got " + sampleRate);
    }
    return sampleRate;
  }

  /**
   * Whether a trace is kept at {@code rate} (ADR 0018). {@code R} is the last 13 hex digits of the
   * trace id as a number (52 bits); the trace is kept when {@code R < rate * 2^52}. A rate of 1 or
   * more always keeps and a rate of 0 or less (or NaN) never does. The same trace id and rate give
   * the same answer in every SDK. A trace id with fewer than 13 trailing hex digits is not kept at
   * a rate below 1.
   */
  public static boolean traceSampled(String traceId, double rate) {
    if (rate >= 1.0) {
      return true;
    }
    if (!(rate > 0.0)) {
      return false;
    }
    if (traceId == null || traceId.length() < R_DIGITS) {
      return false;
    }
    long r = 0;
    for (int i = traceId.length() - R_DIGITS; i < traceId.length(); i++) {
      int digit = Character.digit(traceId.charAt(i), 16);
      if (digit < 0) {
        return false;
      }
      r = (r << 4) | digit;
    }
    return (double) r < rate * RANGE;
  }

  /**
   * Request stage for a request without a trace: decided on a fresh random trace id at the
   * configured {@code sampleRate}. The framework filters use {@link #onRequest(Supplier, String,
   * double)}.
   */
  public RequestDecision onRequest(Supplier<RequestInfo> info) {
    ThreadLocalRandom random = ThreadLocalRandom.current();
    String traceId = String.format("%016x%016x", random.nextLong(), random.nextLong());
    return onRequest(info, traceId, sampleRate);
  }

  /**
   * Request stage without a remote cap; see {@link #onRequest(Supplier, String, double, double)}.
   */
  public RequestDecision onRequest(Supplier<RequestInfo> info, String traceId, double rate) {
    return onRequest(info, traceId, rate, 1.0);
  }

  /**
   * Request stage. {@code info} is only built when a {@code sampleOnRequest} callback is set.
   *
   * <p>The remote cap narrows whatever decides: the rate becomes {@code min(rate, cap)}, a
   * probability the callback answers becomes {@code min(p, cap)}, and a callback's KEEP is kept
   * at {@code cap}, by the trace id.
   *
   * @param traceId the request's trace id; every decision is a function of it
   * @param rate the trace's rate: the incoming root rate or the local {@code sampleRate}
   * @param cap the remote policy's sample rate (1 when there is none)
   */
  public RequestDecision onRequest(Supplier<RequestInfo> info, String traceId, double rate, double cap) {
    SampleDecision callback = SampleDecision.UNDECIDED;
    if (onRequest != null) {
      callback = call(() -> onRequest.sample(info.get()), requestWarned, "sampleOnRequest");
    }
    double decidedAt = Math.min(requestRate(callback, rate), cap);
    if (callback.kind() == SampleDecision.Kind.DROP) {
      return new RequestDecision(State.OUT, callback, traceId, decidedAt, cap);
    }
    if (callback.isUndecided() && onResponse != null) {
      return new RequestDecision(State.PENDING, callback, traceId, decidedAt, cap);
    }
    State state = traceSampled(traceId, decidedAt) ? State.IN : State.OUT;
    return new RequestDecision(state, callback, traceId, decidedAt, cap);
  }

  private static double requestRate(SampleDecision callback, double rate) {
    return switch (callback.kind()) {
      case KEEP -> 1.0;
      case DROP -> 0.0;
      case PROBABILITY -> callback.probability();
      case UNDECIDED -> rate;
    };
  }

  /**
   * Response stage: whether the request's detail is kept. {@code info} is only built when a
   * {@code sampleOnResponse} callback is set and the request stage did not drop the request.
   */
  public boolean onResponse(RequestDecision decision, Supplier<SampleResponseInfo> info) {
    return decide(decision, info) == Outcome.KEPT;
  }

  /** The outcome of the response stage. */
  public enum Outcome {
    /** Detail is kept. */
    KEPT,
    /** Dropped by the rate or at the request stage. */
    DROPPED,
    /** Dropped by what {@code sampleOnResponse} answered; a slow request stays dropped too. */
    DROPPED_ON_RESPONSE
  }

  /**
   * The response stage's outcome and the probability it was reached with.
   *
   * @param outcome whether detail is kept
   * @param sampleRate the probability that this request's detail was stored (ADR 0018): the rate
   *     the request stage decided at, lowered to {@code min(rate, p)} by a probability {@code
   *     sampleOnResponse} answered. A {@code sampleOnResponse} KEEP leaves it, except for a
   *     request the rate had not decided yet, which is then kept at the remote cap. The request's
   *     spans carry it as {@code sample_rate}.
   */
  public record Verdict(Outcome outcome, double sampleRate) {}

  /** Same as {@link #onResponse}, also telling a {@code sampleOnResponse} drop from the others. */
  public Outcome decide(RequestDecision decision, Supplier<SampleResponseInfo> info) {
    return verdict(decision, info).outcome();
  }

  /** Same as {@link #decide}, also telling the probability the detail was stored with. */
  public Verdict verdict(RequestDecision decision, Supplier<SampleResponseInfo> info) {
    if (decision == null) {
      return new Verdict(Outcome.DROPPED, 0.0);
    }
    String traceId = decision.traceId();
    if (decision.state() == State.OUT) {
      return new Verdict(Outcome.DROPPED, decision.rate());
    }
    // PENDING: the rate was left for the response stage, so a callback verdict here replaces it
    // (within the remote cap). IN: the request stage already decided, a verdict here only narrows.
    boolean pending = decision.state() == State.PENDING;
    if (onResponse != null) {
      SampleDecision callback =
          call(() -> onResponse.sample(info.get()), responseWarned, "sampleOnResponse");
      switch (callback.kind()) {
        case KEEP -> {
          if (!pending) {
            return new Verdict(Outcome.KEPT, decision.rate());
          }
          boolean keep = traceSampled(traceId, decision.cap());
          return new Verdict(keep ? Outcome.KEPT : Outcome.DROPPED, decision.cap());
        }
        case DROP -> {
          return new Verdict(Outcome.DROPPED_ON_RESPONSE, decision.rate());
        }
        case PROBABILITY -> {
          double rate = Math.min(pending ? decision.cap() : decision.rate(), callback.probability());
          boolean keep = traceSampled(traceId, rate);
          return new Verdict(keep ? Outcome.KEPT : Outcome.DROPPED_ON_RESPONSE, rate);
        }
        default -> {
          // UNDECIDED: the request stage's decision stands.
        }
      }
    }
    boolean keep = !pending || traceSampled(traceId, decision.rate());
    return new Verdict(keep ? Outcome.KEPT : Outcome.DROPPED, decision.rate());
  }

  private SampleDecision call(Supplier<SampleDecision> callback, AtomicBoolean warned, String name) {
    try {
      SampleDecision result = callback.get();
      return result == null ? SampleDecision.UNDECIDED : result;
    } catch (RuntimeException ex) {
      if (warned.compareAndSet(false, true)) {
        LOGGER.log(Level.WARNING, "API Lens " + name + " callback threw; treating it as UNDECIDED", ex);
      }
      return SampleDecision.UNDECIDED;
    }
  }
}
