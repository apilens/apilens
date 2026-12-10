package ai.apilens;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.junit.jupiter.api.Assumptions.assumeTrue;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import org.junit.jupiter.api.Test;

/**
 * The sampling decision and the {@code tracestate} member every SDK and the Go helper must agree
 * on (ADR 0018), from the shared fixture {@code test/fixtures/sampling/decisions.json}.
 */
class SamplingFixtureTest {
  private static final Path FIXTURE = Path.of("..", "..", "test", "fixtures", "sampling", "decisions.json");

  private static JsonNode fixture() throws IOException {
    assumeTrue(Files.isRegularFile(FIXTURE), "not in the monorepo");
    return new ObjectMapper().readTree(Files.readString(FIXTURE));
  }

  @Test
  void everyDecisionMatchesTheFixture() throws IOException {
    JsonNode decisions = fixture().get("decisions");
    assertTrue(decisions.size() > 0);
    int kept = 0;
    for (JsonNode decision : decisions) {
      String traceId = decision.get("trace_id").asText();
      double rate = decision.get("rate").asDouble();
      boolean keep = decision.get("keep").asBoolean();
      assertEquals(keep, Sampler.traceSampled(traceId, rate), traceId + " at " + rate);
      // The same id and rate give the same answer every time, and through the sampler too.
      assertEquals(keep, Sampler.traceSampled(traceId, rate), traceId + " at " + rate + " (again)");
      Sampler sampler = new Sampler(rate, null, null);
      assertEquals(keep ? Sampler.State.IN : Sampler.State.OUT,
          sampler.onRequest(() -> null, traceId, rate).state(), traceId + " at " + rate + " (sampler)");
      Sampler callback = new Sampler(1.0, request -> SampleDecision.probability(rate), null);
      assertEquals(keep, callback.onResponse(callback.onRequest(() -> null, traceId, 1.0), () -> null),
          traceId + " at " + rate + " (probability)");
      kept += keep ? 1 : 0;
    }
    assertTrue(kept > 0 && kept < decisions.size(), "the fixture has both verdicts");
  }

  @Test
  void everyTracestateHeaderParsesAsTheFixtureSays() throws IOException {
    JsonNode cases = fixture().get("tracestate").get("parse");
    assertTrue(cases.size() > 0);
    for (JsonNode parse : cases) {
      String header = parse.get("header").isNull() ? null : parse.get("header").asText();
      Double expected = parse.get("rate").isNull() ? null : parse.get("rate").asDouble();
      assertEquals(expected, TraceContext.parseTracestateRate(header), "tracestate: " + header);
    }
  }

  @Test
  void everyTracestateHeaderIsBuiltAsTheFixtureSays() throws IOException {
    JsonNode cases = fixture().get("tracestate").get("build");
    assertTrue(cases.size() > 0);
    for (JsonNode build : cases) {
      double rate = build.get("rate").asDouble();
      String existing = build.get("existing").asText();
      String header = build.get("header").asText();
      assertEquals(header, TraceContext.buildTracestate(rate, existing), rate + " + " + existing);
      // What is built reads back as the rate that was written.
      assertEquals(TraceContext.parseTracestateRate(header), TraceContext.parseTracestateRate(
          TraceContext.buildTracestate(rate, existing)));
      assertFalse(header.isEmpty());
    }
  }

  @Test
  void aTraceCarriesItsRateAndItsTruthfulFlag() {
    String incoming = "00-4bf92f3577b34da6a3a7ffffffffffff-00f067aa0ba902b7-00";
    TraceContext trace = TraceContext.begin(incoming);
    // Until a filter records the decision a trace counts as kept at rate 1.
    assertTrue(trace.sampled());
    assertEquals(1.0, trace.sampleRate());
    assertTrue(trace.traceparent().endsWith("-01"), "the incoming flag is not used");
    assertEquals("apilens=r:1", trace.tracestate(""));

    trace.sampling(0.25, false);
    assertEquals("00-4bf92f3577b34da6a3a7ffffffffffff-" + trace.spanId() + "-00", trace.traceparent());
    assertEquals("apilens=r:0.25", trace.tracestate(null));
    assertEquals("apilens=r:0.25,vendor=x", trace.tracestate("vendor=x, apilens=r:0.9"));

    trace.sampling(0.25, true);
    assertTrue(trace.traceparent().endsWith("-01"));
  }
}
