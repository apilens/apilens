package ai.apilens;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertSame;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.util.Map;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.DoubleSupplier;
import java.util.function.Supplier;
import org.junit.jupiter.api.Test;

class SamplerTest {
  private static final RequestInfo REQUEST =
      new RequestInfo("GET", "/orders/1", "/orders/1?x=1", Map.of("user-agent", "curl/8"));
  private static final Supplier<RequestInfo> REQUEST_INFO = () -> REQUEST;

  private static Supplier<SampleResponseInfo> response(int status, SampleDecision requestDecision) {
    return () -> new SampleResponseInfo(
        REQUEST, "/orders/{id}", status, 12.5, ApiLensConsumer.empty(), requestDecision);
  }

  private static boolean sample(Sampler sampler, int status) {
    Sampler.RequestDecision decision = sampler.onRequest(REQUEST_INFO);
    return sampler.onResponse(decision, response(status, decision.callback()));
  }

  /** A PRNG that fails the test if it is consulted. */
  private static final DoubleSupplier NO_RANDOM = () -> {
    throw new AssertionError("random must not be consulted");
  };

  @Test
  void rateOneKeepsEverythingAndRateZeroDropsEverythingWithoutRolling() {
    Sampler all = new Sampler(1.0, null, null, NO_RANDOM);
    Sampler none = new Sampler(0.0, null, null, NO_RANDOM);
    for (int i = 0; i < 1_000; i++) {
      assertTrue(sample(all, 200));
      assertFalse(sample(none, 200));
    }
    assertEquals(Sampler.State.OUT, none.onRequest(REQUEST_INFO).state());
    assertFalse(none.onRequest(REQUEST_INFO).mayKeep());
  }

  @Test
  void sampleRateIsStatisticallyAccurateOver10kRequests() {
    for (double rate : new double[] {0.1, 0.25, 0.5, 0.9}) {
      Sampler sampler = new Sampler(rate, null, null);
      int kept = 0;
      int n = 10_000;
      for (int i = 0; i < n; i++) {
        if (sample(sampler, 200)) {
          kept++;
        }
      }
      // 5 standard deviations: a false failure is ~1 in 3.5 million runs.
      double tolerance = 5 * Math.sqrt(rate * (1 - rate) / n);
      assertEquals(rate, kept / (double) n, tolerance, "rate " + rate);
    }
  }

  @Test
  void probabilityDecisionsAreStatisticallyAccurate() {
    Sampler sampler = new Sampler(1.0, request -> SampleDecision.probability(0.2), null);
    int kept = 0;
    int n = 10_000;
    for (int i = 0; i < n; i++) {
      if (sample(sampler, 200)) {
        kept++;
      }
    }
    assertEquals(0.2, kept / (double) n, 5 * Math.sqrt(0.2 * 0.8 / n));
  }

  @Test
  void validatesRatesAndProbabilities() {
    assertThrows(IllegalArgumentException.class, () -> new Sampler(-0.01, null, null));
    assertThrows(IllegalArgumentException.class, () -> new Sampler(1.01, null, null));
    assertThrows(IllegalArgumentException.class, () -> new Sampler(Double.NaN, null, null));
    assertThrows(IllegalArgumentException.class, () -> SampleDecision.probability(-1));
    assertThrows(IllegalArgumentException.class, () -> SampleDecision.probability(1.5));
    assertThrows(IllegalArgumentException.class, () -> SampleDecision.probability(Double.NaN));
    assertEquals(SampleDecision.probability(0.5), SampleDecision.probability(0.5));
    assertSame(SampleDecision.KEEP, SampleDecision.of(true));
    assertSame(SampleDecision.DROP, SampleDecision.of(false));
  }

  @Test
  void requestCallbackKeepAndDropOverrideTheRate() {
    Sampler keep = new Sampler(0.0, request -> SampleDecision.KEEP, null, NO_RANDOM);
    Sampler drop = new Sampler(1.0, request -> SampleDecision.DROP, null, NO_RANDOM);
    assertTrue(sample(keep, 200));
    assertFalse(sample(drop, 200));
  }

  @Test
  void requestCallbackUndecidedOrNullFallsBackToTheRate() {
    assertTrue(sample(new Sampler(1.0, request -> SampleDecision.UNDECIDED, null, NO_RANDOM), 200));
    assertFalse(sample(new Sampler(0.0, request -> SampleDecision.UNDECIDED, null, NO_RANDOM), 200));
    assertTrue(sample(new Sampler(1.0, request -> null, null, NO_RANDOM), 200));
    assertFalse(sample(new Sampler(0.0, request -> null, null, NO_RANDOM), 200));
  }

  @Test
  void requestCallbackSeesTheRequest() {
    Sampler sampler = new Sampler(1.0, request -> {
      assertEquals("GET", request.method());
      assertEquals("/orders/1", request.path());
      assertEquals("curl/8", request.userAgent());
      return SampleDecision.DROP;
    }, null);
    assertFalse(sample(sampler, 200));
  }

  @Test
  void callbackExceptionsAreTreatedAsUndecided() {
    AtomicInteger calls = new AtomicInteger();
    RequestSampler throwingRequest = request -> {
      calls.incrementAndGet();
      throw new IllegalStateException("boom");
    };
    ResponseSampler throwingResponse = response -> {
      calls.incrementAndGet();
      throw new IllegalStateException("boom");
    };
    Sampler keep = new Sampler(1.0, throwingRequest, throwingResponse, NO_RANDOM);
    Sampler drop = new Sampler(0.0, throwingRequest, throwingResponse, NO_RANDOM);
    for (int i = 0; i < 3; i++) {
      assertTrue(sample(keep, 200));
      assertFalse(sample(drop, 200));
    }
    assertEquals(12, calls.get());
  }

  @Test
  void responseCallbackKeepsOnlyErrorsEvenAtRateZero() {
    Sampler sampler = new Sampler(
        0.0, null, response -> SampleDecision.of(response.statusCode() >= 500), NO_RANDOM);
    assertFalse(sample(sampler, 200));
    assertFalse(sample(sampler, 404));
    assertTrue(sample(sampler, 500));
    assertTrue(sample(sampler, 503));
  }

  @Test
  void responseCallbackUndecidedFallsBackToTheRateOrThePriorDecision() {
    ResponseSampler undecided = response -> SampleDecision.UNDECIDED;
    assertTrue(sample(new Sampler(1.0, null, undecided, NO_RANDOM), 200));
    assertFalse(sample(new Sampler(0.0, null, undecided, NO_RANDOM), 200));
    // Kept at the request stage, undecided at the response stage: stays kept.
    assertTrue(sample(new Sampler(0.0, request -> SampleDecision.KEEP, undecided, NO_RANDOM), 200));
    assertTrue(sample(new Sampler(0.0, request -> SampleDecision.KEEP, response -> null, NO_RANDOM), 200));
  }

  @Test
  void responseCallbackCanDropARequestKeptAtTheRequestStage() {
    Sampler sampler = new Sampler(
        1.0, request -> SampleDecision.KEEP, response -> SampleDecision.DROP, NO_RANDOM);
    assertFalse(sample(sampler, 200));
  }

  @Test
  void responseCallbackCannotKeepARequestDroppedAtTheRequestStage() {
    AtomicInteger responseCalls = new AtomicInteger();
    Sampler sampler = new Sampler(1.0, request -> SampleDecision.DROP, response -> {
      responseCalls.incrementAndGet();
      return SampleDecision.KEEP;
    }, NO_RANDOM);
    assertFalse(sample(sampler, 500));
    assertEquals(0, responseCalls.get(), "a dropped request is final");
  }

  @Test
  void responseCallbackSeesTheRequestDecisionAndResponse() {
    Sampler sampler = new Sampler(0.0, request -> SampleDecision.probability(1.0), response -> {
      assertEquals(SampleDecision.probability(1.0), response.requestDecision());
      assertEquals("/orders/{id}", response.route());
      assertEquals(201, response.statusCode());
      assertEquals(12.5, response.responseTimeMs());
      return SampleDecision.UNDECIDED;
    }, NO_RANDOM);
    assertTrue(sample(sampler, 201));
  }

  // Kept at 0.5 and above, dropped below: its last 13 hex digits are just under 2^51.
  private static final String UNDER_HALF = "4bf92f3577b34da6a3a7ffffffffffff";
  // Dropped at 0.5, kept just above: its last 13 hex digits are exactly 2^51.
  private static final String AT_HALF = "4bf92f3577b34da6a3a8000000000000";

  private static boolean sample(Sampler sampler, String traceId, double rate) {
    Sampler.RequestDecision decision = sampler.onRequest(REQUEST_INFO, traceId, rate);
    return sampler.onResponse(decision, response(200, decision.callback()));
  }

  @Test
  void probabilityAndRateFollowTheTraceIdNotARandomSource() {
    Sampler probability = new Sampler(1.0, request -> SampleDecision.probability(0.5), null, NO_RANDOM);
    Sampler rate = new Sampler(0.5, null, null, NO_RANDOM);
    Sampler deferred = new Sampler(0.5, null, response -> SampleDecision.UNDECIDED, NO_RANDOM);
    for (int i = 0; i < 3; i++) {
      assertTrue(sample(probability, UNDER_HALF, 1.0));
      assertFalse(sample(probability, AT_HALF, 1.0));
      assertTrue(sample(rate, UNDER_HALF, 0.5));
      assertFalse(sample(rate, AT_HALF, 0.5));
      assertTrue(sample(deferred, UNDER_HALF, 0.5));
      assertFalse(sample(deferred, AT_HALF, 0.5));
    }
    // The rate passed with the trace decides, not the sampler's own.
    assertFalse(sample(rate, UNDER_HALF, 0.25));
    assertTrue(sample(rate, AT_HALF, 0.75));
  }

  @Test
  void traceSampledIsDeterministicAndBounded() {
    assertTrue(Sampler.traceSampled(UNDER_HALF, 0.5));
    assertFalse(Sampler.traceSampled(AT_HALF, 0.5));
    assertEquals(Sampler.traceSampled(UNDER_HALF, 0.3), Sampler.traceSampled(UNDER_HALF, 0.3));
    assertTrue(Sampler.traceSampled("ffffffffffffffffffffffffffffffff", 1.0));
    assertFalse(Sampler.traceSampled("00000000000000000000000000000000", 0.0));
    assertTrue(Sampler.traceSampled("00000000000000000000000000000000", 0.000001));
    assertTrue(Sampler.traceSampled(UNDER_HALF.toUpperCase(), 0.5), "hex case does not matter");
    assertFalse(Sampler.traceSampled(UNDER_HALF, Double.NaN));
    // No usable trace id: never kept below rate 1, always at 1.
    assertFalse(Sampler.traceSampled("", 0.9));
    assertFalse(Sampler.traceSampled(null, 0.9));
    assertFalse(Sampler.traceSampled("zzzzzzzzzzzzzzzz", 0.9));
    assertTrue(Sampler.traceSampled("", 1.0));
  }

  private static Sampler.Verdict verdict(Sampler sampler, String traceId, double rate, double cap) {
    Sampler.RequestDecision decision = sampler.onRequest(REQUEST_INFO, traceId, rate, cap);
    return sampler.verdict(decision, response(200, decision.callback()));
  }

  private static final Sampler.Outcome KEPT = Sampler.Outcome.KEPT;
  private static final Sampler.Outcome DROPPED = Sampler.Outcome.DROPPED;
  private static final Sampler.Outcome DROPPED_ON_RESPONSE = Sampler.Outcome.DROPPED_ON_RESPONSE;

  @Test
  void verdictCarriesTheProbabilityTheDetailWasStoredWith() {
    // The rate decides: min(rate, cap).
    Sampler rate = new Sampler(0.5, null, null);
    Sampler.RequestDecision byRate = rate.onRequest(REQUEST_INFO, UNDER_HALF, 0.5);
    assertEquals(0.5, byRate.rate());
    assertEquals(1.0, byRate.cap());
    assertEquals(UNDER_HALF, byRate.traceId());
    assertFalse(byRate.decidedByCallback());
    assertEquals(new Sampler.Verdict(KEPT, 0.5), verdict(rate, UNDER_HALF, 0.5, 1.0));
    assertEquals(new Sampler.Verdict(DROPPED, 0.5), verdict(rate, AT_HALF, 0.5, 1.0));
    assertEquals(new Sampler.Verdict(KEPT, 0.5), verdict(rate, UNDER_HALF, 1.0, 0.5));
    assertEquals(new Sampler.Verdict(DROPPED, 0.25), verdict(rate, UNDER_HALF, 0.25, 0.5));

    // A request callback's KEEP: 1 without a remote cap, else kept at the cap by the trace id.
    Sampler keep = new Sampler(0.0, request -> SampleDecision.KEEP, null);
    assertTrue(keep.onRequest(REQUEST_INFO, AT_HALF, 0.0).decidedByCallback());
    assertEquals(new Sampler.Verdict(KEPT, 1.0), verdict(keep, AT_HALF, 0.0, 1.0));
    assertEquals(new Sampler.Verdict(KEPT, 0.5), verdict(keep, UNDER_HALF, 0.0, 0.5));
    assertEquals(new Sampler.Verdict(DROPPED, 0.5), verdict(keep, AT_HALF, 0.0, 0.5));
    assertEquals(Sampler.State.OUT, keep.onRequest(REQUEST_INFO, UNDER_HALF, 1.0, 0.0).state());

    // A request callback's probability: min(p, cap), whatever the trace's rate.
    Sampler probability = new Sampler(1.0, request -> SampleDecision.probability(0.75), null);
    assertEquals(new Sampler.Verdict(KEPT, 0.75), verdict(probability, AT_HALF, 0.0, 1.0));
    assertEquals(new Sampler.Verdict(DROPPED, 0.5), verdict(probability, AT_HALF, 1.0, 0.5));
    assertEquals(new Sampler.Verdict(KEPT, 0.5), verdict(probability, UNDER_HALF, 1.0, 0.5));

    Sampler drop = new Sampler(1.0, request -> SampleDecision.DROP, null);
    assertEquals(DROPPED, verdict(drop, UNDER_HALF, 1.0, 1.0).outcome());

    // sampleOnResponse on a request the request stage already decided only narrows.
    Sampler keptThenProbability = new Sampler(
        1.0, request -> SampleDecision.KEEP, response -> SampleDecision.probability(0.5));
    assertEquals(new Sampler.Verdict(KEPT, 0.5), verdict(keptThenProbability, UNDER_HALF, 1.0, 1.0));
    assertEquals(new Sampler.Verdict(DROPPED_ON_RESPONSE, 0.5), verdict(keptThenProbability, AT_HALF, 1.0, 1.0));
    Sampler quarterThenProbability = new Sampler(
        1.0, request -> SampleDecision.probability(0.75), response -> SampleDecision.probability(0.9));
    assertEquals(new Sampler.Verdict(KEPT, 0.75), verdict(quarterThenProbability, AT_HALF, 1.0, 1.0),
        "min(request-stage rate, p)");
    Sampler probabilityThenKeep = new Sampler(
        1.0, request -> SampleDecision.probability(0.75), response -> SampleDecision.KEEP);
    assertEquals(new Sampler.Verdict(KEPT, 0.75), verdict(probabilityThenKeep, AT_HALF, 1.0, 1.0),
        "a response KEEP leaves the request-stage rate");

    // sampleOnResponse on a request the rate had not decided yet (PENDING) replaces the rate,
    // within the remote cap.
    Sampler dropOnResponse = new Sampler(1.0, null, response -> SampleDecision.DROP);
    assertEquals(Sampler.State.PENDING, dropOnResponse.onRequest(REQUEST_INFO, UNDER_HALF, 1.0).state());
    assertEquals(DROPPED_ON_RESPONSE, verdict(dropOnResponse, UNDER_HALF, 1.0, 1.0).outcome());
    Sampler keepOnResponse = new Sampler(0.0, null, response -> SampleDecision.KEEP);
    assertEquals(new Sampler.Verdict(KEPT, 1.0), verdict(keepOnResponse, AT_HALF, 0.0, 1.0));
    assertEquals(new Sampler.Verdict(KEPT, 0.5), verdict(keepOnResponse, UNDER_HALF, 0.0, 0.5));
    assertEquals(new Sampler.Verdict(DROPPED, 0.5), verdict(keepOnResponse, AT_HALF, 0.0, 0.5));
    Sampler probabilityOnResponse = new Sampler(0.0, null, response -> SampleDecision.probability(0.5));
    assertEquals(new Sampler.Verdict(KEPT, 0.5), verdict(probabilityOnResponse, UNDER_HALF, 0.0, 1.0));
    assertEquals(new Sampler.Verdict(DROPPED_ON_RESPONSE, 0.5), verdict(probabilityOnResponse, AT_HALF, 0.0, 1.0));
    assertEquals(new Sampler.Verdict(DROPPED_ON_RESPONSE, 0.25), verdict(probabilityOnResponse, UNDER_HALF, 0.0, 0.25));
    Sampler undecidedOnResponse = new Sampler(0.5, null, response -> SampleDecision.UNDECIDED);
    assertEquals(new Sampler.Verdict(KEPT, 0.5), verdict(undecidedOnResponse, UNDER_HALF, 0.5, 1.0));
    assertEquals(new Sampler.Verdict(DROPPED, 0.5), verdict(undecidedOnResponse, AT_HALF, 0.5, 1.0));
  }

  @Test
  void requestInfoIsOnlyBuiltWhenACallbackNeedsIt() {
    Sampler sampler = new Sampler(1.0, null, null, NO_RANDOM);
    Sampler.RequestDecision decision = sampler.onRequest(() -> {
      throw new AssertionError("request info must not be built");
    });
    assertTrue(sampler.onResponse(decision, () -> {
      throw new AssertionError("response info must not be built");
    }));
  }
}
