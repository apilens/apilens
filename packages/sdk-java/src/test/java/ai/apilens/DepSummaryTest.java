package ai.apilens;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.io.IOException;
import java.io.InputStream;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.stream.Stream;
import org.junit.jupiter.api.DynamicTest;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.TestFactory;

/**
 * The dependency summary and the slow-request tracker (ADR 0012). {@code deps_golden.json} is the
 * table every SDK and ingest share ({@code internal/ingest/testdata/deps_golden.json}).
 */
class DepSummaryTest {
  private static final ObjectMapper JSON = new ObjectMapper();

  private static JsonNode golden() throws IOException {
    try (InputStream in = DepSummaryTest.class.getResourceAsStream("/deps_golden.json")) {
      assertNotNull(in, "deps_golden.json is not on the test classpath");
      return JSON.readTree(in);
    }
  }

  private static Map<String, Object> group(List<Map<String, Object>> deps, String kind, String system) {
    return deps.stream()
        .filter(dep -> dep.get("kind").equals(kind) && dep.get("system").equals(system))
        .findFirst()
        .orElseThrow(() -> new AssertionError("no " + kind + "/" + system + " group in " + deps));
  }

  @Test
  void theGoldenTableIsThere() throws IOException {
    assertTrue(golden().path("groups").size() >= 20, "expected the shared identity cases");
  }

  @TestFactory
  Stream<DynamicTest> identityIsNormalisedLikeTheGoldenTable() throws IOException {
    List<DynamicTest> tests = new ArrayList<>();
    for (JsonNode c : golden().path("groups")) {
      JsonNode in = c.path("in");
      JsonNode out = c.path("out");
      tests.add(DynamicTest.dynamicTest(in.toString(), () -> {
        DepSummary summary = new DepSummary();
        summary.add(in.get(0).asText(), in.get(1).asText(), in.get(2).asText(), in.get(3).asText(), 1.0, false);
        Map<String, Object> group = summary.toWire().get(0);
        assertEquals(
            List.of(out.get(0).asText(), out.get(1).asText(), out.get(2).asText(), out.get(3).asText()),
            List.of(group.get("kind"), group.get("system"), group.get("target"), group.get("operation")));
      }));
    }
    return tests.stream();
  }

  @Test
  void countsCallsTimeAndErrorsPerGroup() {
    DepSummary summary = new DepSummary();
    summary.add("db", "postgres", "orders", "select", 2.0004, false);
    summary.add("db", "postgresql", "orders", "SELECT", 5.5, true);
    summary.add("db", "postgresql", "orders", "INSERT", Double.NaN, false);
    summary.add("http", "", "https://api.stripe.com/v1/charges", "post", -3.0, false);

    List<Map<String, Object>> deps = summary.toWire();
    assertEquals(3, deps.size(), deps.toString());
    Map<String, Object> select = deps.get(0);
    assertEquals("SELECT", select.get("operation"));
    assertEquals(2L, select.get("calls"));
    assertEquals(7.5, select.get("total_ms"));
    assertEquals(5.5, select.get("max_ms"));
    assertEquals(1L, select.get("errors"));
    assertEquals(0.0, deps.get(1).get("total_ms"), "a non-finite duration counts as 0");
    assertEquals(0.0, deps.get(2).get("total_ms"), "a negative duration counts as 0");
    assertEquals("api.stripe.com", deps.get(2).get("target"));
  }

  @Test
  void foldPastTheCapKeepsPerKindTotals() {
    DepSummary summary = new DepSummary();
    for (int i = 0; i < 80; i++) {
      summary.add("db", "postgresql", "tenant_" + i, "SELECT", i + 1, i % 10 == 0);
    }
    for (int i = 0; i < 5; i++) {
      summary.add("http", "", "http://svc-" + i + ".internal/x", "GET", 0.5, false);
    }

    List<Map<String, Object>> deps = summary.toWire();
    assertTrue(deps.size() <= DepSummary.MAX_DEP_GROUPS, "got " + deps.size());
    assertEquals(47, deps.size(), "the 45 largest plus one other group per kind");
    Map<String, Object> dbOther = group(deps, "db", "other");
    Map<String, Object> httpOther = group(deps, "http", "other");
    assertEquals("", dbOther.get("target"));
    assertEquals("", dbOther.get("operation"));
    // The 45 largest are tenants 35..79; tenants 0..34 (1..35 ms) and the 5 HTTP calls fold.
    assertEquals(35L, dbOther.get("calls"));
    assertEquals(630.0, dbOther.get("total_ms"));
    assertEquals(35.0, dbOther.get("max_ms"));
    assertEquals(4L, dbOther.get("errors"));
    assertEquals(5L, httpOther.get("calls"));
    assertEquals(2.5, httpOther.get("total_ms"));
    assertTrue(deps.stream().anyMatch(dep -> dep.get("target").equals("tenant_79")), "the largest is kept");
    assertFalse(deps.stream().anyMatch(dep -> dep.get("target").equals("tenant_0")), "the smallest is folded");

    long calls = deps.stream().filter(dep -> dep.get("kind").equals("db"))
        .mapToLong(dep -> (Long) dep.get("calls")).sum();
    double total = deps.stream().filter(dep -> dep.get("kind").equals("db"))
        .mapToDouble(dep -> (Double) dep.get("total_ms")).sum();
    assertEquals(80L, calls, "calls per kind stay exact");
    assertEquals(80 * 81 / 2.0, total, 1e-6, "time per kind stays exact");
  }

  @Test
  void exactlyTheCapIsNotFolded() {
    DepSummary summary = new DepSummary();
    for (int i = 0; i < DepSummary.MAX_DEP_GROUPS; i++) {
      summary.add("db", "mysql", "db_" + i, "SELECT", 1.0, false);
    }
    List<Map<String, Object>> deps = summary.toWire();
    assertEquals(DepSummary.MAX_DEP_GROUPS, deps.size());
    assertFalse(deps.stream().anyMatch(dep -> dep.get("system").equals("other")));
  }

  @Test
  void liveGroupsAreBounded() {
    DepSummary summary = new DepSummary();
    for (int i = 0; i < DepSummary.MAX_LIVE_GROUPS + 300; i++) {
      summary.add("db", "postgresql", "tenant_" + i, "SELECT", 1.0, false);
    }
    List<Map<String, Object>> deps = summary.toWire();
    assertTrue(deps.size() <= DepSummary.MAX_DEP_GROUPS);
    long calls = deps.stream().mapToLong(dep -> (Long) dep.get("calls")).sum();
    assertEquals(DepSummary.MAX_LIVE_GROUPS + 300, calls, "every call is still counted");
  }

  @Test
  void aRequestWithoutCallsHasNoDepsOnTheWire() {
    ApiLensConfig config = ApiLensConfig.builder().apiKey("test").build();
    Map<String, Object> wire = RequestRecord.builder().path("/orders").build().toWire(config);
    assertFalse(wire.containsKey("deps"));

    DepSummary summary = new DepSummary();
    summary.add("db", "h2", "orders", "SELECT", 1.0, false);
    wire = RequestRecord.builder().path("/orders").deps(summary.toWire()).build().toWire(config);
    assertEquals(summary.toWire(), wire.get("deps"));
  }

  @Test
  void aSpanWithoutARequestCarriesNoAttribution() {
    ApiLensConfig config = ApiLensConfig.builder().apiKey("test").build();
    SpanRecord span = SpanRecord.builder().traceId("t").spanId("s").name("job").build();
    Map<String, Object> wire = span.toWire(config);
    for (String key : List.of("attribution", "root_method", "root_path", "consumer_id", "consumer_group")) {
      assertFalse(wire.containsKey(key), key);
    }

    wire = span.attributedTo("get", "/orders/{id}", ApiLensConsumer.of("user-1", "Alice", "pro")).toWire(config);
    assertEquals("request", wire.get("attribution"));
    assertEquals("GET", wire.get("root_method"));
    assertEquals("/orders/{id}", wire.get("root_path"));
    assertEquals("user-1", wire.get("consumer_id"));
    assertEquals("pro", wire.get("consumer_group"));
    assertEquals("job", wire.get("name"));

    wire = span.attributedTo("GET", "/orders", null).toWire(config);
    assertEquals("request", wire.get("attribution"));
    assertEquals("", wire.get("consumer_id"));
  }

  @Test
  void slowNeedsTheFloorWhileAnEndpointIsNew() {
    SlowTracker tracker = new SlowTracker();
    assertFalse(tracker.observe("GET", "/orders", 900));
    assertTrue(tracker.observe("GET", "/orders", 1500));
  }

  @Test
  void slowIsTwiceTheRecentP95ForASlowEndpoint() {
    SlowTracker tracker = new SlowTracker();
    for (int i = 0; i < 30; i++) {
      tracker.observe("GET", "/report", 2000);
    }
    assertFalse(tracker.observe("GET", "/report", 3000), "under twice the p95");
    assertTrue(tracker.observe("GET", "/report", 5000));
  }

  @Test
  void slowNeverGoesBelowTheFloorForAFastEndpoint() {
    SlowTracker tracker = new SlowTracker();
    for (int i = 0; i < 30; i++) {
      tracker.observe("GET", "/ping", 5);
    }
    assertFalse(tracker.observe("GET", "/ping", 500), "100x the p95 but under 1 s");
    assertTrue(tracker.observe("GET", "/ping", 1200));
  }

  @Test
  void slowTrackerKeepsOnlyTheLast100Requests() {
    SlowTracker tracker = new SlowTracker();
    for (int i = 0; i < 100; i++) {
      tracker.observe("GET", "/report", 5000);
    }
    assertFalse(tracker.observe("GET", "/report", 9000));
    for (int i = 0; i < 100; i++) {
      tracker.observe("GET", "/report", 10);
    }
    assertTrue(tracker.observe("GET", "/report", 1500), "the old slow samples left the window");
  }

  @Test
  void slowTrackerBoundsItsEndpoints() {
    SlowTracker tracker = new SlowTracker();
    for (int i = 0; i < SlowTracker.MAX_ENDPOINTS; i++) {
      for (int n = 0; n < 20; n++) {
        tracker.observe("GET", "/e/" + i, 3000);
      }
    }
    // A tracked endpoint with a 3 s p95 needs 6 s; an untracked one only the floor.
    assertFalse(tracker.observe("GET", "/e/0", 4000));
    for (int n = 0; n < 30; n++) {
      tracker.observe("GET", "/new", 3000);
    }
    assertTrue(tracker.observe("GET", "/new", 4000));
    assertFalse(tracker.observe("GET", "/new", 900));
  }
}
