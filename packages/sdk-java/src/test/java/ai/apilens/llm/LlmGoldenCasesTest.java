package ai.apilens.llm;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

import ai.apilens.llm.LlmTestSupport.RecordingClient;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.stream.Stream;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.DynamicTest;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.TestFactory;

/**
 * The golden LLM-call cases every SDK shares ({@code test/fixtures/llm/cases.json}, read from the
 * repository, never copied): each case's request and response go through the provider match, the
 * request parser and the call lifecycle, and the record must carry what the case pins.
 */
public class LlmGoldenCasesTest {
  private static final ObjectMapper JSON = new ObjectMapper();
  private static final Path CASES = Path.of("..", "..", "test", "fixtures", "llm", "cases.json");
  private static final List<String> BUCKETS = List.of(
      "input", "cache_read", "cache_write_5m", "cache_write_1h", "output", "reasoning", "audio_in", "audio_out",
      "image_in");

  private RecordingClient client;

  @AfterEach
  void tearDown() {
    ApiLensLlm.uninstrument();
  }

  @Test
  void theSharedFixtureIsThere() throws IOException {
    JsonNode cases = JSON.readTree(Files.readAllBytes(CASES)).path("cases");
    assertTrue(cases.size() >= 16, "expected the 16 shared cases, got " + cases.size());
  }

  @TestFactory
  Stream<DynamicTest> everyGoldenCase() throws IOException {
    JsonNode cases = JSON.readTree(Files.readAllBytes(CASES)).path("cases");
    List<DynamicTest> tests = new ArrayList<>();
    for (JsonNode c : cases) {
      tests.add(DynamicTest.dynamicTest(c.path("name").asText(), () -> run(c, false)));
      // The same bytes, fed one at a time: chunk boundaries must not change the record.
      tests.add(DynamicTest.dynamicTest(c.path("name").asText() + " (byte by byte)", () -> run(c, true)));
    }
    return tests.stream();
  }

  private void run(JsonNode c, boolean byteByByte) throws IOException {
    client = new RecordingClient(Map.of());
    ApiLensLlm.instrument(client);
    LlmProviders.Target target = LlmProviders.match(c.path("host").asText(), c.path("path").asText(), Map.of());
    assertNotNull(target, "not recognised as an LLM call");
    byte[] request = JSON.writeValueAsBytes(c.path("request"));
    LlmCall call = LlmHttp.begin(target, name -> null, request, null, "", "");
    assertNotNull(call);
    String contentType = c.path("content_type").asText();
    call.onResponse(c.path("status").asInt(), name -> name.equals("content-type") ? contentType : null);
    byte[] body = responseBytes(c);
    if (byteByByte) {
      for (int i = 0; i < body.length; i++) {
        call.feed(body, i, 1);
      }
    } else {
      call.feed(body, 0, body.length);
    }
    call.complete();
    check(c.path("expect"), client.only());
  }

  static byte[] responseBytes(JsonNode c) throws IOException {
    if (c.has("sse")) {
      StringBuilder out = new StringBuilder();
      c.path("sse").forEach(event -> out.append(event.asText()).append("\n\n"));
      return out.toString().getBytes(StandardCharsets.UTF_8);
    }
    if (c.has("ndjson")) {
      StringBuilder out = new StringBuilder();
      c.path("ndjson").forEach(line -> out.append(line.asText()).append("\n"));
      return out.toString().getBytes(StandardCharsets.UTF_8);
    }
    return JSON.writeValueAsBytes(c.path("body"));
  }

  @SuppressWarnings("unchecked")
  public static void check(JsonNode expect, Map<String, Object> wire) {
    String context = "record " + wire;
    expect.fields().forEachRemaining(entry -> {
      String key = entry.getKey();
      JsonNode want = entry.getValue();
      switch (key) {
        case "usage" -> {
          Map<String, Object> usage = (Map<String, Object>) wire.get("usage");
          for (String bucket : BUCKETS) {
            long expected = want.path(bucket).asLong(0);
            assertEquals(expected, ((Number) usage.get(bucket)).longValue(), bucket + " of " + context);
          }
        }
        case "usage_includes" -> {
          Map<String, Object> usage = (Map<String, Object>) wire.get("usage");
          want.fields().forEachRemaining(bucket -> assertEquals(bucket.getValue().asLong(),
              ((Number) usage.get(bucket.getKey())).longValue(), bucket.getKey() + " of " + context));
        }
        case "usage_min" -> {
          Map<String, Object> usage = (Map<String, Object>) wire.get("usage");
          want.fields().forEachRemaining(min -> assertTrue(
              ((Number) usage.get(min.getKey())).longValue() >= min.getValue().asLong(),
              min.getKey() + " below " + min.getValue() + " in " + context));
        }
        case "has_ttft" -> assertEquals(want.asBoolean(), wire.containsKey("ttft_ms"), "ttft_ms in " + context);
        case "tool_calls" -> {
          List<String> expected = new ArrayList<>();
          want.forEach(name -> expected.add(name.asText()));
          assertEquals(expected, wire.get("tool_calls"), key + " of " + context);
        }
        case "streaming", "usage_estimated" ->
            assertEquals(want.asBoolean(), wire.get(key), key + " of " + context);
        case "units", "provider_cost_usd" ->
            assertEquals(want.asDouble(), ((Number) wire.get(key)).doubleValue(), 1e-12, key + " of " + context);
        default -> assertEquals(want.asText(), String.valueOf(wire.getOrDefault(key, "")), key + " of " + context);
      }
    });
    // Ingest's own checks (internal/ingest/llm.go): a provider and a model are required.
    assertFalse(String.valueOf(wire.get("provider")).isBlank(), "provider of " + context);
    assertTrue(!String.valueOf(wire.get("request_model")).isBlank()
        || !String.valueOf(wire.get("response_model")).isBlank(), "a model in " + context);
  }
}
