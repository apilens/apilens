package ai.apilens;

import static org.junit.jupiter.api.Assertions.assertArrayEquals;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.junit.jupiter.api.Assumptions.assumeTrue;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.io.IOException;
import java.io.InputStream;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.stream.Stream;
import org.junit.jupiter.api.DynamicTest;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.TestFactory;

/**
 * The cross-SDK dependency summary fixture (ADR 0012): the dependency calls of one request and the
 * {@code deps} every SDK must send for them. The canonical copy is
 * {@code test/fixtures/traces/deps_request_fixture.json}; its README defines the order of the
 * groups.
 */
class DepsCrossSdkTest {
  private static final String NAME = "deps_request_fixture.json";
  private static final ObjectMapper JSON = new ObjectMapper();

  private static byte[] fixture() throws IOException {
    try (InputStream in = DepsCrossSdkTest.class.getResourceAsStream("/" + NAME)) {
      assertNotNull(in, NAME + " is not on the test classpath");
      return in.readAllBytes();
    }
  }

  @Test
  void theFixtureIsTheCanonicalOne() throws IOException {
    // Maven runs the tests from the module directory, packages/sdk-java.
    Path canonical = Path.of("..", "..", "test", "fixtures", "traces", NAME);
    assumeTrue(Files.isRegularFile(canonical), "not in the monorepo");
    assertArrayEquals(Files.readAllBytes(canonical), fixture());
  }

  @TestFactory
  Stream<DynamicTest> theSummaryIsTheExpectedOne() throws IOException {
    JsonNode cases = JSON.readTree(fixture()).path("cases");
    assertTrue(cases.size() >= 3, "expected the shared cases");
    List<DynamicTest> tests = new ArrayList<>();
    for (JsonNode c : cases) {
      tests.add(DynamicTest.dynamicTest(c.path("name").asText(), () -> {
        DepSummary summary = new DepSummary();
        for (JsonNode call : c.path("calls")) {
          summary.add(
              call.path("kind").asText(),
              call.path("system").asText(),
              call.path("target").asText(),
              call.path("operation").asText(),
              call.path("duration_ms").asDouble(),
              call.path("error").asBoolean());
        }
        List<Map<String, Object>> got = summary.toWire();
        JsonNode want = c.path("deps");
        assertEquals(want.size(), got.size(), "groups: " + got);
        for (int i = 0; i < want.size(); i++) {
          JsonNode w = want.get(i);
          Map<String, Object> g = got.get(i);
          String at = "group " + i + " of " + got;
          assertEquals(8, g.size(), at);
          assertEquals(w.path("kind").asText(), g.get("kind"), at);
          assertEquals(w.path("system").asText(), g.get("system"), at);
          assertEquals(w.path("target").asText(), g.get("target"), at);
          assertEquals(w.path("operation").asText(), g.get("operation"), at);
          assertEquals(w.path("calls").asLong(), ((Number) g.get("calls")).longValue(), at);
          assertEquals(w.path("total_ms").asDouble(), ((Number) g.get("total_ms")).doubleValue(), at);
          assertEquals(w.path("max_ms").asDouble(), ((Number) g.get("max_ms")).doubleValue(), at);
          assertEquals(w.path("errors").asLong(), ((Number) g.get("errors")).longValue(), at);
        }
      }));
    }
    return tests.stream();
  }
}
