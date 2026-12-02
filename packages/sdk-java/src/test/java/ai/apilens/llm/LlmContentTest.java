package ai.apilens.llm;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

import ai.apilens.ApiLensConfig;
import ai.apilens.ApiLensConsumer;
import ai.apilens.TraceContext;
import ai.apilens.llm.LlmTestSupport.RecordingClient;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Random;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.logging.Handler;
import java.util.logging.Level;
import java.util.logging.LogRecord;
import java.util.logging.Logger;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import java.util.stream.Stream;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.DynamicTest;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.TestFactory;

/**
 * Opt-in LLM content capture (P8.2): the shared {@code content_cases} golden table, the option and
 * env var, the sample decision, redaction, media markers, caps, and failure isolation.
 */
public class LlmContentTest {
  private static final ObjectMapper JSON = new ObjectMapper();
  private static final Path CASES = Path.of("..", "..", "test", "fixtures", "llm", "cases.json");
  private static final String OPENAI = "api.openai.com";
  private static final String CHAT = "/v1/chat/completions";
  /** The contract's regex verbatim (JDK 19+ reads \b as ASCII, like JS and RE2). */
  private static final Pattern CONTRACT_REGEX = Pattern.compile(
      "[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}|\\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}"
          + "|\\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{10,}|\\bAKIA[0-9A-Z]{16}\\b|\\bAIza[0-9A-Za-z_-]{35}"
          + "|\\bgh[pousr]_[A-Za-z0-9]{20,}|\\bxox[abprs]-[A-Za-z0-9-]{10,}"
          + "|\\beyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}");

  @AfterEach
  void tearDown() {
    ApiLensLlm.uninstrument();
    LlmContent.beforeBuild = null;
  }

  private static RecordingClient contentClient() {
    RecordingClient client = new RecordingClient(Map.of(), b -> b.captureLlmContent(true));
    ApiLensLlm.instrument(client);
    return client;
  }

  // ---- golden cases ------------------------------------------------------------------

  @TestFactory
  Stream<DynamicTest> everyContentGoldenCase() throws IOException {
    JsonNode cases = JSON.readTree(Files.readAllBytes(CASES)).path("content_cases");
    assertTrue(cases.isArray() && cases.size() >= 7, "cases.json has no content_cases");
    List<DynamicTest> tests = new ArrayList<>();
    for (JsonNode c : cases) {
      tests.add(DynamicTest.dynamicTest(c.path("name").asText(), () -> runGolden(c, false)));
      tests.add(DynamicTest.dynamicTest(c.path("name").asText() + " (byte by byte)", () -> runGolden(c, true)));
    }
    return tests.stream();
  }

  /** Expands the fixture's {@code {"$repeat": s, "times": n}} and {@code {"$concat": [parts]}}, recursively. */
  static JsonNode expand(JsonNode node) {
    if (node.isObject() && node.has("$repeat") && node.size() == 2 && node.has("times")) {
      return JSON.getNodeFactory().textNode(expand(node.get("$repeat")).asText().repeat(node.get("times").asInt()));
    }
    if (node.isObject() && node.has("$concat") && node.size() == 1) {
      StringBuilder out = new StringBuilder();
      node.get("$concat").forEach(part -> out.append(expand(part).asText()));
      return JSON.getNodeFactory().textNode(out.toString());
    }
    if (node.isObject()) {
      ObjectNode copy = JSON.createObjectNode();
      node.fields().forEachRemaining(e -> copy.set(e.getKey(), expand(e.getValue())));
      return copy;
    }
    if (node.isArray()) {
      ArrayNode copy = JSON.createArrayNode();
      node.forEach(item -> copy.add(expand(item)));
      return copy;
    }
    return node;
  }

  @Test
  void fixtureExpansion() throws IOException {
    assertEquals(JSON.readTree("{\"a\":[\"xxx\",\"pre-yy!\"]}"), expand(JSON.readTree(
        "{\"a\":[{\"$repeat\":\"x\",\"times\":3},{\"$concat\":[\"pre-\",{\"$repeat\":\"y\",\"times\":2},\"!\"]}]}")));
  }

  private void runGolden(JsonNode raw, boolean byteByByte) throws IOException {
    JsonNode c = expand(raw);
    RecordingClient client = contentClient();
    LlmProviders.Target target = LlmProviders.match(c.path("host").asText(), c.path("path").asText(), Map.of());
    assertNotNull(target, "not recognised as an LLM call");
    LlmCall call = LlmHttp.begin(target, name -> null, JSON.writeValueAsBytes(c.path("request")), null, "", "");
    assertNotNull(call);
    String contentType = c.path("content_type").asText();
    call.onResponse(c.path("status").asInt(), name -> name.equals("content-type") ? contentType : null);
    byte[] body = LlmGoldenCasesTest.responseBytes(c);
    if (byteByByte) {
      for (int i = 0; i < body.length; i++) {
        call.feed(body, i, 1);
      }
    } else {
      call.feed(body, 0, body.length);
    }
    call.complete();
    Map<String, Object> wire = client.only();
    JsonNode expect = c.path("expect_content");
    if (expect.isNull()) {
      assertFalse(wire.containsKey("content"), "no content expected: " + wire.get("content"));
    } else {
      JsonNode got = JSON.valueToTree(wire.get("content"));
      // Short messages: the capped cases hold 70k-character strings.
      assertTrue(expect.equals(got), c.path("name").asText() + ": " + abbreviate(got.toString()));
    }
  }

  private static String abbreviate(String value) {
    return value.replaceAll("(.)\\1{20,}", "$1...");
  }

  private static JsonNode firstCase(String name) throws IOException {
    for (JsonNode c : JSON.readTree(Files.readAllBytes(CASES)).path("content_cases")) {
      if (c.path("name").asText().equals(name)) {
        return c;
      }
    }
    throw new AssertionError("no case " + name);
  }

  // ---- the option ------------------------------------------------------------------

  @Test
  void offByDefault() throws IOException {
    RecordingClient client = new RecordingClient(Map.of());
    ApiLensLlm.instrument(client);
    assertFalse(client.config().captureLlmContent());
    call(chatRequest("hello"), 200, reply("hi"));
    assertFalse(client.only().containsKey("content"));
  }

  @Test
  void envVarTurnsItOnAndCodeWins() {
    assertTrue(ApiLensConfig.builderFromEnv(Map.of("APILENS_CAPTURE_LLM_CONTENT", "true")).apiKey("k").build()
        .captureLlmContent());
    assertTrue(ApiLensConfig.builderFromEnv(Map.of("APILENS_CAPTURE_LLM_CONTENT", "1")).apiKey("k").build()
        .captureLlmContent());
    assertFalse(ApiLensConfig.builderFromEnv(Map.of()).apiKey("k").build().captureLlmContent());
    assertFalse(ApiLensConfig.builderFromEnv(Map.of("APILENS_CAPTURE_LLM_CONTENT", "true")).apiKey("k")
        .captureLlmContent(false).build().captureLlmContent());
    assertTrue(ApiLensConfig.builderFromEnv(Map.of()).apiKey("k").captureLlmContent(true).build()
        .captureLlmContent());
    // Content needs call capture.
    assertFalse(ApiLensConfig.builder().apiKey("k").captureLlmContent(true).captureLlmCalls(false).build()
        .captureLlmContent());
  }

  // ---- the sample decision -------------------------------------------------------------

  @Test
  void followsTheRequestSampleDecision() throws IOException {
    RecordingClient client = contentClient();
    for (boolean sampled : new boolean[] {true, false}) {
      client.clear();
      TraceContext trace = TraceContext.begin(null);
      LlmContext.beginRequest(trace);
      try (TraceContext.Scope ignored = trace.makeCurrent()) {
        call(chatRequest("hello"), 200, reply("hi"));
      }
      assertTrue(client.wires().isEmpty(), "held until the request is captured");
      LlmContext.stampRequest(client, trace, "POST", "/chat", "", "", ApiLensConsumer.empty(), sampled);
      Map<String, Object> wire = client.only();
      assertEquals("request", wire.get("attribution"));
      assertEquals(sampled, wire.containsKey("content"), "sampled=" + sampled);

      // A call finishing after the request was captured follows the same decision.
      client.clear();
      try (TraceContext.Scope ignored = trace.makeCurrent()) {
        call(chatRequest("later"), 200, reply("ok"));
      }
      assertEquals(sampled, client.only().containsKey("content"), "after response, sampled=" + sampled);
    }
  }

  @Test
  void anUnrecordedRequestKeepsContentOnlyWhenSampledInAtRequestTime() throws IOException {
    RecordingClient client = contentClient();
    for (boolean in : new boolean[] {true, false}) {
      client.clear();
      TraceContext trace = TraceContext.begin(null);
      LlmContext.beginRequest(trace, in);
      try (TraceContext.Scope ignored = trace.makeCurrent()) {
        call(chatRequest("hello"), 200, reply("hi"));
      }
      LlmContext.endRequest(trace);
      Map<String, Object> wire = client.only();
      assertEquals("none", wire.get("attribution"));
      assertEquals(in, wire.containsKey("content"), "held call, request-time decision in=" + in);
      // A call finishing after the request ended follows the same decision.
      client.clear();
      try (TraceContext.Scope ignored = trace.makeCurrent()) {
        call(chatRequest("later"), 200, reply("ok"));
      }
      assertEquals(in, client.only().containsKey("content"), "late call, in=" + in);
    }
  }

  @Test
  void stampingWithoutADecisionKeepsContent() throws IOException {
    RecordingClient client = contentClient();
    TraceContext trace = TraceContext.begin(null);
    LlmContext.beginRequest(trace);
    try (TraceContext.Scope ignored = trace.makeCurrent()) {
      call(chatRequest("hello"), 200, reply("hi"));
    }
    LlmContext.stampRequest(client, trace, "POST", "/chat", "", "", ApiLensConsumer.empty());
    assertTrue(client.only().containsKey("content"));
  }

  @Test
  void aRequestSampledOutAtRequestTimeBuildsNoContent() throws IOException {
    RecordingClient client = contentClient();
    TraceContext trace = TraceContext.begin(null);
    LlmContext.beginRequest(trace, false);
    LlmCall call;
    try (TraceContext.Scope ignored = trace.makeCurrent()) {
      call = LlmHttp.begin(LlmProviders.match(OPENAI, CHAT, Map.of()), name -> null, chatRequest("hello"), null, "", "");
    }
    assertFalse(call.capturesContent(), "no content is built for a request already sampled out");
    assertEquals(0, call.contentRequestBytesHeld());
    byte[] body = reply("hi");
    call.onResponse(200, name -> name.equals("content-type") ? "application/json" : null);
    call.feed(body, 0, body.length);
    call.complete();
    // An error at the response flips the request to kept: the content does not come back.
    LlmContext.stampRequest(client, trace, "POST", "/chat", "", "", ApiLensConsumer.empty(), true);
    Map<String, Object> wire = client.only();
    assertEquals("request", wire.get("attribution"));
    assertFalse(wire.containsKey("content"));
  }

  @Test
  void rawRequestBytesAreReleasedOnceParsed() throws IOException {
    RecordingClient client = contentClient();
    LlmCall call = LlmHttp.begin(LlmProviders.match(OPENAI, CHAT, Map.of()), name -> null, chatRequest("hello"),
        null, "", "");
    assertTrue(call.capturesContent());
    assertEquals(0, call.contentRequestBytesHeld(), "the request body is normalised at once, not kept");
    byte[] body = reply("hi");
    call.onResponse(200, name -> name.equals("content-type") ? "application/json" : null);
    call.feed(body, 0, body.length);
    call.complete();
    assertEquals("hello", JSON.valueToTree(client.only().get("content")).path("messages").get(0).path("text").asText());
  }

  @Test
  void contentHeldPerRequestIsBoundedAndTheOverflowCounted() throws IOException {
    RecordingClient client = contentClient();
    ObjectNode big = JSON.createObjectNode().put("model", "gpt-4o");
    ArrayNode messages = big.putArray("messages");
    for (int i = 0; i < 4; i++) {
      messages.addObject().put("role", "user").put("content", "q".repeat(60_000));
    }
    byte[] bigRequest = JSON.writeValueAsBytes(big);
    TraceContext trace = TraceContext.begin(null);
    LlmContext.beginRequest(trace, true);
    try (TraceContext.Scope ignored = trace.makeCurrent()) {
      for (int i = 0; i < 5; i++) {
        call(bigRequest, 200, reply("hi")); // 240002 bytes each: the fifth goes over 1 MiB
      }
      call(chatRequest("small"), 200, reply("hi")); // still fits
    }
    LlmContext.stampRequest(client, trace, "POST", "/chat", "", "", ApiLensConsumer.empty(), true);
    List<Map<String, Object>> wires = client.wires();
    assertEquals(6, wires.size(), "every call is sent");
    for (int i = 0; i < 6; i++) {
      assertEquals(i != 4, wires.get(i).containsKey("content"), "call " + i);
    }
    assertEquals(1L, client.dropCounts().get("llm_content_overflow"));
  }

  @Test
  void outsideARequestContentIsKept() throws IOException {
    RecordingClient client = contentClient();
    try (LlmContext.Scope ignored = ApiLensLlm.job("digest")) {
      call(chatRequest("hello"), 200, reply("hi"));
    }
    Map<String, Object> wire = client.only();
    assertEquals("job", wire.get("attribution"));
    assertTrue(wire.containsKey("content"));
  }

  // ---- caps ------------------------------------------------------------------------------

  @Test
  void perStringCapWithTheExactMarker() throws IOException {
    RecordingClient client = contentClient();
    String big = "a".repeat(70_000);
    call(chatRequest(big), 200, reply("short"));
    JsonNode content = JSON.valueToTree(client.only().get("content"));
    JsonNode message = content.path("messages").get(0);
    assertEquals("a".repeat(65_536) + "…[truncated]", message.path("text").asText());
    assertTrue(message.path("truncated").asBoolean());
    assertTrue(content.path("truncated").asBoolean());
    assertFalse(content.path("reply").has("truncated"), "the reply was not cut");
  }

  @Test
  void perCallCapSpendsOnReplyThenSystemThenNewestToOldest() {
    List<LlmContent.Message> messages = new ArrayList<>();
    messages.add(new LlmContent.Message("system").text("s".repeat(10)));
    for (int i = 0; i < 5; i++) {
      messages.add(new LlmContent.Message("user").text(String.valueOf((char) ('a' + i)).repeat(60_000)));
    }
    messages.add(new LlmContent.Message("user").text("x"));
    messages.add(new LlmContent.Message("user").text(""));
    LlmContent.Message reply = new LlmContent.Message("assistant").text("r".repeat(70_000));
    reply.toolCalls.add(new LlmContent.Tool("t1", "f", "{\"q\":\"" + "z".repeat(10) + "\"}"));
    JsonNode content = JSON.valueToTree(LlmContent.build(messages, reply, null).content());
    // 1. The reply: its text at the per-string cap, then its arguments.
    assertEquals("r".repeat(65_536) + "\u2026[truncated]", content.path("reply").path("text").asText());
    String args = content.path("reply").path("tool_calls").get(0).path("arguments").asText();
    assertEquals("{\"q\":\"zzzzzzzzzz\"}", args);
    JsonNode m = content.path("messages");
    // 2. The system prompt. 3. The newest messages back to the oldest; the order is kept.
    assertEquals("s".repeat(10), m.get(0).path("text").asText());
    assertEquals("", m.get(7).path("text").asText());
    assertEquals("x", m.get(6).path("text").asText());
    for (int i = 3; i <= 5; i++) {
      assertEquals(60_000, m.get(i).path("text").asText().length(), "message " + i);
      assertFalse(m.get(i).has("truncated"));
    }
    int left = 262_144 - 65_536 - args.length() - 10 - 1 - 3 * 60_000;
    assertEquals("b".repeat(left) + "\u2026[truncated]", m.get(2).path("text").asText());
    assertEquals("\u2026[truncated]", m.get(1).path("text").asText(), "the oldest turn is cut first");
    assertTrue(m.get(1).path("truncated").asBoolean());
    assertTrue(content.path("truncated").asBoolean());
  }

  @Test
  void aCutNeverSplitsAMultiByteCharacter() {
    // 3-byte characters: 65536 is not a multiple of 3.
    LlmContent.Cut euro = LlmContent.cut("€".repeat(30_000), 65_536);
    assertTrue(euro.cut());
    assertEquals("€".repeat(21_845) + "…[truncated]", euro.value());
    assertEquals(65_535, euro.keptBytes());
    // 4-byte characters (surrogate pairs) are never split either.
    String emoji = "😀";
    LlmContent.Cut faces = LlmContent.cut("a" + emoji.repeat(20_000), 65_536);
    assertEquals("a" + emoji.repeat(16_383) + "…[truncated]", faces.value());
    assertEquals(65_533, faces.keptBytes());
    // Exactly at the limit: not cut.
    LlmContent.Cut exact = LlmContent.cut(emoji.repeat(16_384), 65_536);
    assertFalse(exact.cut());
    // A 2-byte character straddling the limit is dropped whole.
    assertEquals("a…[truncated]", LlmContent.cut("aé", 2).value());
  }

  // ---- media markers -----------------------------------------------------------------------

  @Test
  void base64MarkerMath() {
    assertEquals("[image 1 KB sha256:d9cae0dbdbf0]", LlmContent.marker("image", "QUJD"));
    assertTrue(LlmContent.marker("audio", "").startsWith("[audio 1 KB sha256:e3b0c44298fc]"));
    // floor(len * 3 / 4) bytes, rounded up to KB, at least 1.
    assertTrue(LlmContent.marker("file", "A".repeat(1364)).startsWith("[file 1 KB "), "1023 bytes");
    assertTrue(LlmContent.marker("file", "A".repeat(1365)).startsWith("[file 1 KB "), "1023 bytes");
    assertTrue(LlmContent.marker("file", "A".repeat(1366)).startsWith("[file 1 KB "), "1024 bytes");
    assertTrue(LlmContent.marker("file", "A".repeat(1368)).startsWith("[file 2 KB "), "1026 bytes");
    assertTrue(LlmContent.marker("file", "A".repeat(4096)).startsWith("[file 3 KB "), "3072 bytes");
    assertTrue(LlmContent.marker("file", "A".repeat(4100)).startsWith("[file 4 KB "), "3075 bytes");
  }

  @Test
  void remoteMediaNeverKeepsTheUrl() throws IOException {
    RecordingClient client = contentClient();
    ObjectNode request = JSON.createObjectNode().put("model", "gpt-4o");
    ArrayNode parts = request.putArray("messages").addObject().put("role", "user").putArray("content");
    parts.addObject().put("type", "image_url").putObject("image_url")
        .put("url", "https://cdn.example.com/x.png?X-Amz-Signature=secret");
    parts.addObject().put("type", "file").putObject("file").put("file_data", "data:application/pdf;base64,QUJD");
    call(JSON.writeValueAsBytes(request), 200, reply("ok"));
    JsonNode content = JSON.valueToTree(client.only().get("content"));
    assertEquals("[image]\n[file 1 KB sha256:d9cae0dbdbf0]", content.path("messages").get(0).path("text").asText());
  }

  // ---- redaction -----------------------------------------------------------------------------

  @Test
  void userBodyFieldPatternsApplyToToolArguments() throws IOException {
    RecordingClient client = new RecordingClient(Map.of(), b -> b.captureLlmContent(true));
    ApiLensLlm.instrument(client, "", "", List.of("customer_?ref"));
    ObjectNode request = JSON.createObjectNode().put("model", "gpt-4o");
    ArrayNode messages = request.putArray("messages");
    ObjectNode assistant = messages.addObject().put("role", "assistant");
    assistant.putNull("content");
    assistant.putArray("tool_calls").addObject().put("id", "c1").put("type", "function").putObject("function")
        .put("name", "lookup").put("arguments", "{\"customer_ref\":\"CR-9\",\"city\":\"Paris\",\"token\":\"t\"}");
    messages.addObject().put("role", "tool").put("tool_call_id", "c1")
        .put("content", "{\"customerRef\":\"CR-9\",\"ok\":true}");
    messages.addObject().put("role", "tool").put("tool_call_id", "c1")
        .put("content", "{\"customer_ref\":\"CR-9\"} trailing text is not JSON");
    call(JSON.writeValueAsBytes(request), 200, reply("ok"));
    JsonNode m = JSON.valueToTree(client.only().get("content")).path("messages");
    assertEquals("{\"customer_ref\":\"[redacted]\",\"city\":\"Paris\",\"token\":\"[redacted]\"}",
        m.get(0).path("tool_calls").get(0).path("arguments").asText());
    assertEquals("{\"customerRef\":\"[redacted]\",\"ok\":true}", m.get(1).path("text").asText());
    assertEquals("{\"customer_ref\":\"CR-9\"} trailing text is not JSON", m.get(2).path("text").asText());
  }

  @Test
  void jsonTextIsRedactedValueByValue() {
    List<LlmContent.Message> messages = new ArrayList<>();
    // A user's JSON text: string values get the pattern (after the decoded \n), not the field rule.
    messages.add(new LlmContent.Message("user").text(
        "{\"password\":\"p\", \"note\":\"a\\nsk-abcdefghijklmnopqrst\", \"ctl\":\"\\u0001\", \"é\":\"ü\"}"));
    // A JSON string text.
    messages.add(new LlmContent.Message("user").text("\"x\\tbob@corp.com\""));
    // Unchanged JSON keeps its bytes (spaces included).
    messages.add(new LlmContent.Message("user").text("{ \"ok\" : 1 }"));
    JsonNode m = JSON.valueToTree(LlmContent.build(messages, null, null).content()).path("messages");
    assertEquals("{\"password\":\"p\",\"note\":\"a\\n[redacted]\",\"ctl\":\"\\u0001\",\"é\":\"ü\"}",
        m.get(0).path("text").asText());
    assertEquals("\"x\\t[redacted]\"", m.get(1).path("text").asText());
    assertEquals("{ \"ok\" : 1 }", m.get(2).path("text").asText());
  }

  @Test
  void secretsAreRedactedAnywhereInText() {
    String text = "mail a.b+c@mail.example.org, key sk-abcdefghijklmnopqrst, aws AKIA" + "ABCDEFGHIJKLMNOP,"
        + " gh ghp_abcdefghijklmnopqrstuvwxyz, slack xoxb-1234567890-abc,"
        + " jwt eyJhbGciOiJI.eyJzdWIiOiIx.c2lnbmF0dXJl; keep task-abcdefghijklmnopqrst";
    assertEquals("mail [redacted], key [redacted], aws [redacted], gh [redacted], slack [redacted],"
        + " jwt [redacted]; keep task-abcdefghijklmnopqrst", LlmContent.redactText(text));
  }

  /** The contract's reference scan: the regex on a view with each JSON escape blanked, spans replaced in the text. */
  private static final Pattern ESCAPE = Pattern.compile("\\\\(?:[nrtbf]|u[0-9A-Fa-f]{4})");

  static String referenceScan(String text) {
    Matcher esc = ESCAPE.matcher(text);
    StringBuilder view = new StringBuilder();
    while (esc.find()) {
      esc.appendReplacement(view, " ".repeat(esc.end() - esc.start()));
    }
    esc.appendTail(view);
    Matcher m = CONTRACT_REGEX.matcher(view);
    StringBuilder out = new StringBuilder();
    int last = 0;
    while (m.find()) {
      out.append(text, last, m.start()).append("[redacted]");
      last = m.end();
    }
    return out.append(text.substring(last)).toString();
  }

  @Test
  void scanTreatsJsonEscapesAsWordBoundaries() {
    assertEquals("done\\n[redacted]", LlmContent.redactText("done\\nsk-proj-abcdefghijklmnop1234"));
    assertEquals("x\\t[redacted]", LlmContent.redactText("x\\tghp_abcdefghijklmnopqrstuvwx1234"));
    assertEquals("y\\u000a[redacted]", LlmContent.redactText("y\\u000aAKIA" + "ABCDEFGHIJKLMNOP"));
    assertEquals("mail\\n[redacted]", LlmContent.redactText("mail\\njane@example.com"));
    // Only the listed escapes are boundaries: "\x" is not, so "xsk-..." stays one word.
    assertEquals("a\\xsk-proj-abcdefghijklmnop1234", LlmContent.redactText("a\\xsk-proj-abcdefghijklmnop1234"));
    // Matched leftmost like the regex: in a backslash pair then n, the second backslash and n form the escape.
    assertEquals(referenceScan("a\\\\nsk-proj-abcdefghijklmnop1234"),
        LlmContent.redactText("a\\\\nsk-proj-abcdefghijklmnop1234"));
  }

  @Test
  void stripeAndGoogleKeys() {
    assertEquals("keys [redacted], [redacted], [redacted] and [redacted]", LlmContent.redactText(
        "keys sk_live_abcdefghij1234, rk_test_ZYXWVUTSRQ9876, pk_live_0123456789 and AIzaSyA1234567890abcdefghijklmnopqrstuv"));
    assertEquals("sk_live_short and xAIzaSyA" + "1234567890abcdefghijklmnopqrstuv",
        LlmContent.redactText("sk_live_short and xAIzaSyA" + "1234567890abcdefghijklmnopqrstuv"));
  }

  @Test
  void jsonKeysAndJsonInsideStringsAreScanned() {
    List<LlmContent.Message> messages = new ArrayList<>();
    messages.add(new LlmContent.Message("tool").text("{\"bob@corp.com\":{\"token\":\"t\"},\"x\":1}"));
    // JSON inside a string: walked (body-field rule of its container included) and put back compact.
    messages.add(new LlmContent.Message("tool").text("{\"text\":\" {\\\"secret\\\": \\\"s\\\", \\\"ok\\\": 1}\"}"));
    // Unchanged nested JSON keeps its bytes, and so does the whole text.
    messages.add(new LlmContent.Message("tool").text("{\"text\":\"{\\\"ok\\\": 1}\", \"n\": 2}"));
    // Not valid JSON: the raw text is still scanned, escape-aware.
    messages.add(new LlmContent.Message("user").text("{\"a\":\"x\\nsk-abcdefghijklmnopqrst\",}"));
    // A JSON string text whose value is JSON.
    messages.add(new LlmContent.Message("user").text("\"{\\\"k\\\":\\\"bob@corp.com\\\"}\""));
    JsonNode m = JSON.valueToTree(LlmContent.build(messages, null, null).content()).path("messages");
    assertEquals("{\"[redacted]\":{\"token\":\"[redacted]\"},\"x\":1}", m.get(0).path("text").asText());
    assertEquals("{\"text\":\"{\\\"secret\\\":\\\"[redacted]\\\",\\\"ok\\\":1}\"}", m.get(1).path("text").asText());
    assertEquals("{\"text\":\"{\\\"ok\\\": 1}\", \"n\": 2}", m.get(2).path("text").asText());
    assertEquals("{\"a\":\"x\\n[redacted]\",}", m.get(3).path("text").asText());
    assertEquals("\"{\\\"k\\\":\\\"[redacted]\\\"}\"", m.get(4).path("text").asText());
  }

  @Test
  void jsonInsideStringsIsDecodedThreeLevelsDeep() throws IOException {
    // Level 1 text -> level 2 string -> level 3 string; the level-3 string is scanned, not parsed.
    String level3 = "{\"note\": \"z\\nsk-abcdefghijklmnopqrst\"}";
    String level2 = "{\"c\": " + quote(level3) + "}";
    String level1 = "{\"b\": " + quote(level2) + "}";
    String text = "{\"a\":" + quote(level1) + "}";
    List<LlmContent.Message> messages = new ArrayList<>();
    messages.add(new LlmContent.Message("user").text(text));
    String got = JSON.valueToTree(LlmContent.build(messages, null, null).content()).path("messages").get(0)
        .path("text").asText();
    assertFalse(got.contains("sk-abcdefghijklmnopqrst"), got);
    JsonNode one = JSON.readTree(got);
    JsonNode two = JSON.readTree(one.path("a").asText());
    JsonNode three = JSON.readTree(two.path("b").asText());
    // Level 3 was scanned as text (escape-aware), not parsed: it keeps its own spacing.
    assertEquals("{\"note\": \"z\\n[redacted]\"}", three.path("c").asText());
  }

  private static String quote(String value) {
    try {
      return JSON.writeValueAsString(value);
    } catch (IOException ex) {
      throw new IllegalStateException(ex);
    }
  }

  @Test
  void redactionMatchesTheContractRegex() {
    // The linear-time scanner against java.util.regex running the contract's regex on the escape view.
    String[] tokens = {"a", "b", "Z", "9", "_", "-", ".", "@", " ", "+", "%", "sk-", "pk-", "AKIA", "ghp_", "xoxb-",
        "eyJ", "com", "io", "x.y", "@a.bc", "\n", "é", "0123456789ABCDEF", "eyJabcdefgh.", "abcdefgh.",
        "sk_live_", "rk_test_", "AIza", "AIzaSyA1234567890abcdefghijklmn", "\\", "\\n", "\\t", "\\u000a", "\\u00E9",
        "\\u12", "\\x", "\\\\", "u0041"};
    Random random = new Random(42);
    for (int run = 0; run < 100_000; run++) {
      StringBuilder s = new StringBuilder();
      int n = random.nextInt(32);
      for (int i = 0; i < n; i++) {
        s.append(tokens[random.nextInt(tokens.length)]);
      }
      String input = s.toString();
      assertEquals(referenceScan(input), LlmContent.redactText(input), "input: " + input);
    }
  }

  @Test
  void pathologicalRunsAreRedactedInLinearTime() {
    String mb = "a".repeat(1 << 20);
    String eyj = "-eyJ".repeat(1 << 18);
    // A JWT-shaped run whose third segment is too short: every eyJ start passes two segments.
    String almost = "eyJ" + "-eyJ".repeat(1 << 18) + ".aaaaaaaa.x";
    for (String input : new String[] {mb, mb + "@", eyj, almost, "sk-" + "a".repeat(1 << 20)}) {
      long started = System.nanoTime();
      String out = LlmContent.redactText(input);
      long ms = (System.nanoTime() - started) / 1_000_000;
      assertTrue(ms < 1000, "redaction of " + input.length() + " chars took " + ms + " ms");
      assertNotNull(out);
    }
    assertEquals(eyj, LlmContent.redactText(eyj));
    assertEquals("[redacted]", LlmContent.redactText("sk-" + "a".repeat(1 << 20)));
  }

  // ---- failures and logging --------------------------------------------------------------------

  @Test
  void aFailureInContentCaptureDropsOnlyTheContent() throws IOException {
    RecordingClient client = contentClient();
    LlmContent.beforeBuild = () -> {
      throw new IllegalStateException("boom");
    };
    call(chatRequest("hello"), 200, reply("hi"));
    Map<String, Object> wire = client.only();
    assertFalse(wire.containsKey("content"));
    assertEquals("gpt-4o", wire.get("request_model"));
    assertEquals("ok", wire.get("status"));
  }

  @Test
  void promptsAndRepliesAreNeverLogged() throws IOException {
    List<LogRecord> logged = new CopyOnWriteArrayList<>();
    Handler handler = new Handler() {
      @Override
      public void publish(LogRecord record) {
        logged.add(record);
      }

      @Override
      public void flush() {}

      @Override
      public void close() {}
    };
    Logger logger = Logger.getLogger("apilens");
    Level previous = logger.getLevel();
    logger.setLevel(Level.ALL);
    logger.addHandler(handler);
    try {
      RecordingClient client = contentClient();
      call(chatRequest("PROMPT-SECRET-1"), 200, reply("REPLY-SECRET-2"));
      LlmContent.beforeBuild = () -> {
        throw new IllegalStateException("PROMPT-SECRET-3");
      };
      call(chatRequest("PROMPT-SECRET-3"), 200, reply("REPLY-SECRET-4"));
      LlmContent.beforeBuild = null;
      // Malformed bodies and streams.
      call("{\"model\":\"gpt-4o\",\"messages\":[{\"role\":\"user\",\"content\":\"PROMPT-SECRET-5\"".getBytes(
          StandardCharsets.UTF_8), 200, "{\"choices\":[{\"message\":{\"content\":\"REPLY-SECRET-6\"".getBytes(
          StandardCharsets.UTF_8));
      assertEquals(3, client.wires().size());
    } finally {
      logger.removeHandler(handler);
      logger.setLevel(previous);
    }
    for (LogRecord record : logged) {
      StringBuilder all = new StringBuilder(String.valueOf(record.getMessage()));
      if (record.getParameters() != null) {
        for (Object p : record.getParameters()) {
          all.append(' ').append(p);
        }
      }
      for (Throwable t = record.getThrown(); t != null; t = t.getCause()) {
        all.append(' ').append(t);
      }
      assertFalse(all.toString().contains("SECRET"), "logged: " + all);
    }
  }

  // ---- providers beyond the golden table --------------------------------------------------------

  @Test
  void anthropicStreamAccumulatesTextAndToolInput() throws IOException {
    RecordingClient client = contentClient();
    String request = "{\"model\":\"claude-sonnet-4-5\",\"stream\":true,\"messages\":[{\"role\":\"user\","
        + "\"content\":[{\"type\":\"tool_result\",\"tool_use_id\":\"t0\",\"content\":[{\"type\":\"text\",\"text\":\"done\"}]},"
        + "{\"type\":\"text\",\"text\":\"next?\"}]}]}";
    String sse = String.join("\n\n",
        "event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"id\":\"m\",\"model\":\"claude-sonnet-4-5\","
            + "\"content\":[],\"usage\":{\"input_tokens\":5,\"output_tokens\":1}}}",
        "event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"thinking\",\"thinking\":\"\"}}",
        "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"thinking_delta\",\"thinking\":\"hmm\"}}",
        "event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":1,\"content_block\":{\"type\":\"text\",\"text\":\"\"}}",
        "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":1,\"delta\":{\"type\":\"text_delta\",\"text\":\"Che\"}}",
        "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":1,\"delta\":{\"type\":\"text_delta\",\"text\":\"cking\"}}",
        "event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":2,\"content_block\":{\"type\":\"tool_use\",\"id\":\"t1\",\"name\":\"weather\",\"input\":{}}}",
        "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":2,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"{\\\"city\\\": \"}}",
        "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":2,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"\\\"Paris\\\"}\"}}",
        "event: message_delta\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"tool_use\"},\"usage\":{\"output_tokens\":9}}",
        "event: message_stop\ndata: {\"type\":\"message_stop\"}") + "\n\n";
    run("api.anthropic.com", "/v1/messages", request, "text/event-stream", sse);
    JsonNode content = JSON.valueToTree(client.only().get("content"));
    assertEquals(JSON.readTree("[{\"role\":\"tool\",\"text\":\"done\",\"tool_call_id\":\"t0\"},"
        + "{\"role\":\"user\",\"text\":\"next?\"}]"), content.path("messages"));
    assertEquals(JSON.readTree("{\"role\":\"assistant\",\"text\":\"Checking\",\"tool_calls\":"
        + "[{\"id\":\"t1\",\"name\":\"weather\",\"arguments\":\"{\\\"city\\\":\\\"Paris\\\"}\"}]}"), content.path("reply"));
  }

  @Test
  void openaiResponsesStreamUsesTheCompletedResponse() throws IOException {
    RecordingClient client = contentClient();
    String request = "{\"model\":\"gpt-4.1\",\"stream\":true,\"input\":[{\"role\":\"developer\",\"content\":\"terse\"},"
        + "{\"role\":\"user\",\"content\":[{\"type\":\"input_text\",\"text\":\"time?\"}]},"
        + "{\"type\":\"function_call\",\"call_id\":\"c1\",\"name\":\"clock\",\"arguments\":\"{}\"},"
        + "{\"type\":\"function_call_output\",\"call_id\":\"c1\",\"output\":\"12:00\"}]}";
    String sse = String.join("\n\n",
        "event: response.output_text.delta\ndata: {\"type\":\"response.output_text.delta\",\"delta\":\"No\"}",
        "event: response.completed\ndata: {\"type\":\"response.completed\",\"response\":{\"id\":\"r\",\"model\":\"gpt-4.1\","
            + "\"status\":\"completed\",\"output\":[{\"type\":\"message\",\"content\":[{\"type\":\"output_text\",\"text\":\"Noon\"}]}],"
            + "\"usage\":{\"input_tokens\":3,\"output_tokens\":1}}}") + "\n\n";
    run("api.openai.com", "/v1/responses", request, "text/event-stream", sse);
    JsonNode content = JSON.valueToTree(client.only().get("content"));
    assertEquals(JSON.readTree("[{\"role\":\"system\",\"text\":\"terse\"},{\"role\":\"user\",\"text\":\"time?\"},"
        + "{\"role\":\"assistant\",\"text\":\"\",\"tool_calls\":[{\"id\":\"c1\",\"name\":\"clock\",\"arguments\":\"{}\"}]},"
        + "{\"role\":\"tool\",\"text\":\"12:00\",\"tool_call_id\":\"c1\"}]"), content.path("messages"));
    assertEquals("Noon", content.path("reply").path("text").asText());
  }

  @Test
  void geminiStreamConcatenatesChunks() throws IOException {
    RecordingClient client = contentClient();
    String request = "{\"contents\":[{\"role\":\"user\",\"parts\":[{\"text\":\"hi\"},"
        + "{\"inlineData\":{\"mimeType\":\"image/png\",\"data\":\"QUJD\"}},{\"fileData\":{\"fileUri\":\"gs://b/x\"}}]}]}";
    String sse = String.join("\n\n",
        "data: {\"candidates\":[{\"content\":{\"role\":\"model\",\"parts\":[{\"text\":\"plan\",\"thought\":true},{\"text\":\"Bon\"}]}}]}",
        "data: {\"candidates\":[{\"content\":{\"role\":\"model\",\"parts\":[{\"text\":\"jour\"}]},\"finishReason\":\"STOP\"}],"
            + "\"usageMetadata\":{\"promptTokenCount\":3,\"candidatesTokenCount\":2},\"modelVersion\":\"gemini-2.5-flash\"}") + "\n\n";
    run("generativelanguage.googleapis.com", "/v1beta/models/gemini-2.5-flash:streamGenerateContent", request,
        "text/event-stream", sse);
    JsonNode content = JSON.valueToTree(client.only().get("content"));
    assertEquals("hi\n[image 1 KB sha256:d9cae0dbdbf0]\n[file]", content.path("messages").get(0).path("text").asText());
    assertEquals("Bonjour", content.path("reply").path("text").asText());
  }

  @Test
  void bedrockConverseStreamFromEventStream() throws IOException {
    RecordingClient client = contentClient();
    String request = "{\"system\":[{\"text\":\"Be brief.\"}],\"messages\":[{\"role\":\"user\",\"content\":["
        + "{\"text\":\"Look\"},{\"image\":{\"format\":\"png\",\"source\":{\"bytes\":\"QUJD\"}}}]},"
        + "{\"role\":\"assistant\",\"content\":[{\"toolUse\":{\"toolUseId\":\"tu1\",\"name\":\"find\",\"input\":{\"q\":\"x\"}}}]},"
        + "{\"role\":\"user\",\"content\":[{\"toolResult\":{\"toolUseId\":\"tu1\",\"content\":[{\"json\":{\"password\":\"p\"}}]}}]}]}";
    LlmProviders.Target target = LlmProviders.match("bedrock-runtime.us-east-1.amazonaws.com",
        "/model/anthropic.claude-3-haiku/converse-stream", Map.of());
    LlmCall call = LlmHttp.begin(target, name -> null, null, null, "", "");
    LlmHttp.contentRequest(call, request.getBytes(StandardCharsets.UTF_8));
    call.onResponse(200, name -> name.equals("content-type") ? "application/vnd.amazon.eventstream" : null);
    for (byte[] frame : List.of(
        LlmTestSupport.eventMessage("messageStart", "{\"role\":\"assistant\"}"),
        LlmTestSupport.eventMessage("contentBlockDelta", "{\"contentBlockIndex\":0,\"delta\":{\"text\":\"Fo\"}}"),
        LlmTestSupport.eventMessage("contentBlockDelta", "{\"contentBlockIndex\":0,\"delta\":{\"text\":\"und\"}}"),
        LlmTestSupport.eventMessage("contentBlockStart",
            "{\"contentBlockIndex\":1,\"start\":{\"toolUse\":{\"toolUseId\":\"tu2\",\"name\":\"open\"}}}"),
        LlmTestSupport.eventMessage("contentBlockDelta",
            "{\"contentBlockIndex\":1,\"delta\":{\"toolUse\":{\"input\":\"{\\\"id\\\": 7}\"}}}"),
        LlmTestSupport.eventMessage("messageStop", "{\"stopReason\":\"tool_use\"}"),
        LlmTestSupport.eventMessage("metadata", "{\"usage\":{\"inputTokens\":4,\"outputTokens\":3}}"))) {
      call.feed(frame, 0, frame.length);
    }
    call.complete();
    JsonNode content = JSON.valueToTree(client.only().get("content"));
    assertEquals(JSON.readTree("[{\"role\":\"system\",\"text\":\"Be brief.\"},"
        + "{\"role\":\"user\",\"text\":\"Look\\n[image 1 KB sha256:d9cae0dbdbf0]\"},"
        + "{\"role\":\"assistant\",\"text\":\"\",\"tool_calls\":[{\"id\":\"tu1\",\"name\":\"find\",\"arguments\":\"{\\\"q\\\":\\\"x\\\"}\"}]},"
        + "{\"role\":\"tool\",\"text\":\"{\\\"password\\\":\\\"[redacted]\\\"}\",\"tool_call_id\":\"tu1\"}]"),
        content.path("messages"));
    assertEquals(JSON.readTree("{\"role\":\"assistant\",\"text\":\"Found\",\"tool_calls\":"
        + "[{\"id\":\"tu2\",\"name\":\"open\",\"arguments\":\"{\\\"id\\\":7}\"}]}"), content.path("reply"));
  }

  @Test
  void ollamaGenerateCarriesNoContent() throws IOException {
    RecordingClient client = contentClient();
    run("localhost:11434", "/api/generate", "{\"model\":\"llama3\",\"prompt\":\"hi\",\"stream\":false}",
        "application/json", "{\"model\":\"llama3\",\"response\":\"yo\",\"done\":true,\"prompt_eval_count\":1,\"eval_count\":1}");
    assertFalse(client.only().containsKey("content"));
  }

  @Test
  void aFailedCallKeepsThePromptWithoutAReply() throws IOException {
    RecordingClient client = contentClient();
    LlmProviders.Target target = LlmProviders.match(OPENAI, CHAT, Map.of());
    LlmCall call = LlmHttp.begin(target, name -> null, chatRequest("hello"), null, "", "");
    call.fail(new java.io.IOException("reset"));
    JsonNode content = JSON.valueToTree(client.only().get("content"));
    assertEquals("hello", content.path("messages").get(0).path("text").asText());
    assertTrue(content.path("reply").isNull());
  }

  @Test
  void goldenFixtureHasTheEmbeddingsCase() throws IOException {
    assertTrue(firstCase("embeddings carry no content").path("expect_content").isNull());
  }

  // ---- helpers ---------------------------------------------------------------------------------

  private static byte[] chatRequest(String prompt) throws IOException {
    ObjectNode request = JSON.createObjectNode().put("model", "gpt-4o");
    request.putArray("messages").addObject().put("role", "user").put("content", prompt);
    return JSON.writeValueAsBytes(request);
  }

  private static byte[] reply(String text) throws IOException {
    ObjectNode body = JSON.createObjectNode().put("id", "c").put("model", "gpt-4o");
    body.putArray("choices").addObject().put("index", 0).put("finish_reason", "stop").putObject("message")
        .put("role", "assistant").put("content", text);
    body.putObject("usage").put("prompt_tokens", 3).put("completion_tokens", 1);
    return JSON.writeValueAsBytes(body);
  }

  private static void call(byte[] request, int status, byte[] body) {
    LlmProviders.Target target = LlmProviders.match(OPENAI, CHAT, Map.of());
    LlmCall call = LlmHttp.begin(target, name -> null, request, null, "", "");
    call.onResponse(status, name -> name.equals("content-type") ? "application/json" : null);
    call.feed(body, 0, body.length);
    call.complete();
  }

  private static void run(String host, String path, String request, String contentType, String body) {
    LlmProviders.Target target = LlmProviders.match(host, path, Map.of());
    assertNotNull(target);
    LlmCall call = LlmHttp.begin(target, name -> null, request.getBytes(StandardCharsets.UTF_8), null, "", "");
    call.onResponse(200, name -> name.equals("content-type") ? contentType : null);
    byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
    call.feed(bytes, 0, bytes.length);
    call.complete();
  }
}
