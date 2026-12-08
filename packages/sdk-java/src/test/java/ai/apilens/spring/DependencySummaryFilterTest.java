package ai.apilens.spring;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

import ai.apilens.ApiLensClient;
import ai.apilens.ApiLensClientTest.IngestServer;
import ai.apilens.ApiLensConfig;
import ai.apilens.ApiLensConsumers;
import ai.apilens.SampleDecision;
import ai.apilens.TraceContext;
import ai.apilens.http.ApiLensHttpTracing;
import ai.apilens.jdbc.ApiLensDataSource;
import ai.apilens.jdbc.ApiLensJdbcTracing;
import ai.apilens.llm.ApiLensLlm;
import com.fasterxml.jackson.databind.JsonNode;
import jakarta.servlet.FilterChain;
import jakarta.servlet.http.HttpServletResponse;
import java.net.URI;
import java.sql.Connection;
import java.sql.SQLException;
import java.sql.Statement;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.function.UnaryOperator;
import javax.sql.DataSource;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.springframework.mock.http.server.reactive.MockServerHttpRequest;
import org.springframework.mock.web.MockHttpServletRequest;
import org.springframework.mock.web.MockHttpServletResponse;
import org.springframework.mock.web.server.MockServerWebExchange;
import reactor.core.publisher.Mono;

/**
 * Trace-first observability (ADR 0012) through the filters: the per-request dependency summary,
 * span attribution and the slow-trace keep.
 */
class DependencySummaryFilterTest {
  private static final String BEST_MATCHING_PATTERN_ATTRIBUTE =
      "org.springframework.web.servlet.HandlerMapping.bestMatchingPattern";

  @AfterEach
  void tearDown() {
    ApiLensLlm.uninstrument();
    ApiLensConsumers.clear();
  }

  private static ApiLensClient client(IngestServer server, UnaryOperator<ApiLensConfig.Builder> configure) {
    ApiLensClient client = new ApiLensClient(configure.apply(ApiLensConfig.builder()
        .apiKey("test")
        .appId("orders-api")
        .baseUrl(server.url() + "/v1")
        .batchSize(10)
        .sendHeartbeat(false)
        .sendMetadata(false)
        .retryBackoffBase(Duration.ofMillis(1))).build());
    client.stop();
    return client;
  }

  private static DataSource h2(ApiLensClient client, String name) throws SQLException {
    JdbcDataSource h2 = new JdbcDataSource();
    h2.setURL("jdbc:h2:mem:" + name + ";DB_CLOSE_DELAY=-1");
    DataSource dataSource = ApiLensDataSource.wrap(h2, ApiLensJdbcTracing.of(client));
    // Outside a request: neither a span nor a dependency.
    try (Connection connection = dataSource.getConnection(); Statement statement = connection.createStatement()) {
      statement.execute("CREATE TABLE IF NOT EXISTS orders (id BIGINT PRIMARY KEY)");
    }
    return dataSource;
  }

  /** A handler that runs two SELECTs and one INSERT, and calls billing twice (one 503). */
  private static FilterChain handler(ApiLensClient client, DataSource dataSource, long sleepMs) {
    ApiLensHttpTracing http = ApiLensHttpTracing.of(client);
    return (request, response) -> {
      try (Connection connection = dataSource.getConnection(); Statement statement = connection.createStatement()) {
        statement.executeQuery("SELECT id FROM orders WHERE id = 1").close();
        statement.executeQuery("SELECT id FROM orders WHERE id = 2").close();
        statement.executeUpdate("INSERT INTO orders VALUES (" + System.nanoTime() + ")");
      } catch (SQLException ex) {
        throw new IllegalStateException(ex);
      }
      http.start("POST", URI.create("https://billing.internal:8443/charge?key=secret")).end(200, null);
      http.start("POST", URI.create("https://billing.internal:8443/charge")).end(503, null);
      if (sleepMs > 0) {
        try {
          Thread.sleep(sleepMs);
        } catch (InterruptedException ex) {
          Thread.currentThread().interrupt();
        }
      }
      ((HttpServletResponse) response).setStatus(200);
    };
  }

  private static MockHttpServletRequest order() {
    MockHttpServletRequest request = new MockHttpServletRequest("GET", "/orders/42");
    request.addHeader("Authorization", "Bearer secret");
    request.setAttribute(BEST_MATCHING_PATTERN_ATTRIBUTE, "/orders/{id}");
    return request;
  }

  private static JsonNode dep(JsonNode record, String kind, String operation) {
    for (JsonNode dep : record.path("deps")) {
      if (dep.path("kind").asText().equals(kind) && dep.path("operation").asText().equals(operation)) {
        return dep;
      }
    }
    throw new AssertionError("no " + kind + " " + operation + " group in " + record.path("deps"));
  }

  private static List<JsonNode> requests(IngestServer server) throws Exception {
    return ApiLensWebFilterE2ETest.records(server, "raw_path");
  }

  private static List<JsonNode> spans(IngestServer server) throws Exception {
    return ApiLensWebFilterE2ETest.records(server, "parent_span_id");
  }

  @Test
  void aSampledOutRequestStillCountsEveryCall() throws Exception {
    try (IngestServer server = IngestServer.start()) {
      ApiLensClient client = client(server, builder -> builder);
      ApiLensSpringFilter filter = new ApiLensSpringFilter(
          client, ApiLensSpringOptions.builder().sampleRate(0.0).build());

      filter.doFilter(order(), new MockHttpServletResponse(), handler(client, h2(client, "sampledout"), 0));
      client.flushAll();

      JsonNode record = requests(server).get(0);
      assertFalse(record.get("sampled").asBoolean());
      assertEquals(3, record.get("deps").size(), record.get("deps").toString());
      JsonNode select = dep(record, "db", "SELECT");
      assertEquals("h2", select.get("system").asText());
      assertEquals("sampledout", select.get("target").asText());
      assertEquals(2, select.get("calls").asInt());
      assertEquals(0, select.get("errors").asInt());
      assertTrue(select.get("total_ms").asDouble() >= select.get("max_ms").asDouble());
      assertEquals(1, dep(record, "db", "INSERT").get("calls").asInt());
      JsonNode billing = dep(record, "http", "POST");
      assertEquals("http", billing.get("system").asText());
      assertEquals("billing.internal:8443", billing.get("target").asText());
      assertEquals(2, billing.get("calls").asInt());
      assertEquals(1, billing.get("errors").asInt(), "a 5xx answer is an error");
      assertTrue(spans(server).isEmpty(), "a fast sampled-out request sends no spans");
      client.shutdown(false);
    }
  }

  @Test
  void aRequestWithoutCallsSendsNoDeps() throws Exception {
    try (IngestServer server = IngestServer.start()) {
      ApiLensClient client = client(server, builder -> builder);
      ApiLensSpringFilter filter = new ApiLensSpringFilter(client, ApiLensSpringOptions.builder().build());

      filter.doFilter(order(), new MockHttpServletResponse(),
          (request, response) -> ((HttpServletResponse) response).setStatus(200));
      client.flushAll();

      assertFalse(requests(server).get(0).has("deps"));
      client.shutdown(false);
    }
  }

  @Test
  void spansCarryTheRequestsEndpointAndConsumer() throws Exception {
    try (IngestServer server = IngestServer.start()) {
      ApiLensClient client = client(server, builder -> builder);
      ApiLensSpringFilter filter = new ApiLensSpringFilter(client, ApiLensSpringOptions.builder().build());
      ApiLensConsumers.setConsumer("user-123", "Alice", "enterprise");

      filter.doFilter(order(), new MockHttpServletResponse(), handler(client, h2(client, "attributed"), 0));
      client.flushAll();

      List<JsonNode> spans = spans(server);
      assertEquals(6, spans.size(), "the server span, three statements and two calls");
      for (JsonNode span : spans) {
        assertEquals("request", span.get("attribution").asText(), span.toString());
        assertEquals("GET", span.get("root_method").asText());
        assertEquals("/orders/{id}", span.get("root_path").asText());
        assertEquals("user-123", span.get("consumer_id").asText());
        assertEquals("enterprise", span.get("consumer_group").asText());
      }
      JsonNode db = spans.stream().filter(span -> span.get("kind").asText().equals("db")).findFirst().orElseThrow();
      assertEquals("attributed", db.get("attributes").get("db.name").asText());
      assertEquals(3, requests(server).get(0).get("deps").size());
      client.shutdown(false);
    }
  }

  @Test
  void captureDependenciesOffStillSendsSpans() throws Exception {
    try (IngestServer server = IngestServer.start()) {
      ApiLensClient client = client(server, builder -> builder.captureDependencies(false));
      ApiLensSpringFilter filter = new ApiLensSpringFilter(client, ApiLensSpringOptions.builder().build());

      filter.doFilter(order(), new MockHttpServletResponse(), handler(client, h2(client, "depsoff"), 0));
      client.flushAll();

      assertFalse(requests(server).get(0).has("deps"));
      assertEquals(6, spans(server).size());
      client.shutdown(false);
    }
  }

  @Test
  void llmCallsAreNotDependencies() throws Exception {
    try (IngestServer server = IngestServer.start()) {
      ApiLensClient client = client(server, builder -> builder);
      ApiLensLlm.instrument(client);
      ApiLensHttpTracing http = ApiLensHttpTracing.of(client);
      ApiLensSpringFilter filter = new ApiLensSpringFilter(client, ApiLensSpringOptions.builder().build());

      filter.doFilter(order(), new MockHttpServletResponse(), (request, response) -> {
        http.start("POST", URI.create("https://api.openai.com/v1/chat/completions")).end(200, null);
        http.start("GET", URI.create("http://inventory.internal/stock")).end(200, null);
        ((HttpServletResponse) response).setStatus(200);
      });
      client.flushAll();

      JsonNode deps = requests(server).get(0).get("deps");
      assertEquals(1, deps.size(), deps.toString());
      assertEquals("inventory.internal", deps.get(0).get("target").asText());
      client.shutdown(false);
    }
  }

  @Test
  void aSlowSampledOutRequestKeepsItsSpans() throws Exception {
    try (IngestServer server = IngestServer.start()) {
      ApiLensClient client = client(server, builder -> builder);
      ApiLensSpringFilter filter = new ApiLensSpringFilter(
          client, ApiLensSpringOptions.builder().sampleRate(0.0).build());
      DataSource dataSource = h2(client, "slowkeep");

      filter.doFilter(order(), new MockHttpServletResponse(), handler(client, dataSource, 0));
      filter.doFilter(order(), new MockHttpServletResponse(), handler(client, dataSource, 1100));
      client.flushAll();

      List<JsonNode> records = requests(server);
      assertEquals(2, records.size());
      for (JsonNode record : records) {
        assertFalse(record.get("sampled").asBoolean(), "the record's own flag does not change");
        assertEquals("", record.get("request_headers").asText(), "headers stay dropped");
        assertEquals(3, record.get("deps").size());
      }
      JsonNode slow = records.get(1);
      List<JsonNode> spans = spans(server);
      assertEquals(6, spans.size(), "only the slow request's spans: " + spans);
      for (JsonNode span : spans) {
        assertEquals(slow.get("trace_id").asText(), span.get("trace_id").asText());
        assertEquals("request", span.get("attribution").asText());
        assertEquals("/orders/{id}", span.get("root_path").asText());
      }
      assertEquals(1, spans.stream().filter(span -> span.get("kind").asText().equals("server")).count());
      client.shutdown(false);
    }
  }

  @Test
  void keepSlowTracesOffDropsASlowSampledOutRequestsSpans() throws Exception {
    try (IngestServer server = IngestServer.start()) {
      ApiLensClient client = client(server, builder -> builder.keepSlowTraces(false));
      ApiLensSpringFilter filter = new ApiLensSpringFilter(
          client, ApiLensSpringOptions.builder().sampleRate(0.0).build());

      filter.doFilter(order(), new MockHttpServletResponse(), handler(client, h2(client, "slowoff"), 1100));
      client.flushAll();

      assertEquals(3, requests(server).get(0).get("deps").size(), "the summary does not depend on it");
      assertTrue(spans(server).isEmpty());
      client.shutdown(false);
    }
  }

  @Test
  void slowDoesNotOverrideASampleOnResponseDrop() throws Exception {
    try (IngestServer server = IngestServer.start()) {
      ApiLensClient client = client(server, builder -> builder);
      ApiLensSpringFilter filter = new ApiLensSpringFilter(client, ApiLensSpringOptions.builder()
          .sampleOnResponse(info -> SampleDecision.DROP)
          .build());

      filter.doFilter(order(), new MockHttpServletResponse(), handler(client, h2(client, "slowdrop"), 1100));
      client.flushAll();

      assertFalse(requests(server).get(0).get("sampled").asBoolean());
      assertTrue(spans(server).isEmpty(), "what the callback dropped stays dropped");
      client.shutdown(false);
    }
  }

  @Test
  void webFluxCountsDependenciesAndStampsSpans() throws Exception {
    try (IngestServer server = IngestServer.start()) {
      ApiLensClient client = client(server, builder -> builder);
      ApiLensHttpTracing http = ApiLensHttpTracing.of(client);
      ApiLensWebFilter sampledOut = new ApiLensWebFilter(
          client, ApiLensSpringOptions.builder().sampleRate(0.0).build());
      ApiLensWebFilter kept = new ApiLensWebFilter(client, ApiLensSpringOptions.builder().build());

      for (ApiLensWebFilter filter : List.of(sampledOut, kept)) {
        MockServerWebExchange exchange = MockServerWebExchange.from(MockServerHttpRequest.get("/orders/42").build());
        filter.filter(exchange, ex -> Mono.deferContextual(context -> {
          TraceContext trace = context.get(TraceContext.class);
          http.start(trace, "GET", URI.create("http://inventory.internal/stock/42")).end(200, null);
          http.start(trace, "GET", URI.create("http://inventory.internal/stock/43")).end(500, null);
          return Mono.<Void>empty();
        })).block();
      }
      client.flushAll();

      List<JsonNode> records = requests(server);
      assertEquals(2, records.size());
      assertFalse(records.get(0).get("sampled").asBoolean());
      for (JsonNode record : records) {
        JsonNode deps = record.get("deps");
        assertEquals(1, deps.size(), deps.toString());
        assertEquals("inventory.internal", deps.get(0).get("target").asText());
        assertEquals(2, deps.get(0).get("calls").asInt());
        assertEquals(1, deps.get(0).get("errors").asInt());
      }
      List<JsonNode> spans = spans(server);
      assertEquals(3, spans.size(), "only the kept request's spans");
      for (JsonNode span : spans) {
        assertEquals(records.get(1).get("trace_id").asText(), span.get("trace_id").asText());
        assertEquals("request", span.get("attribution").asText());
        assertEquals("GET", span.get("root_method").asText());
        assertEquals(records.get(1).get("path").asText(), span.get("root_path").asText());
      }
      client.shutdown(false);
    }
  }

  @Test
  void propertiesAndEnvironmentSetBothOptions() {
    ApiLensProperties properties = new ApiLensProperties();
    properties.setApiKey("test");
    assertTrue(properties.toClientConfig().captureDependencies());
    assertTrue(properties.toClientConfig().keepSlowTraces());
    properties.setCaptureDependencies(false);
    properties.setKeepSlowTraces(false);
    assertFalse(properties.toClientConfig().captureDependencies());
    assertFalse(properties.toClientConfig().keepSlowTraces());

    ApiLensConfig fromEnv = ApiLensConfig.fromEnv(Map.of(
        "APILENS_API_KEY", "test",
        "APILENS_CAPTURE_DEPENDENCIES", "false",
        "APILENS_KEEP_SLOW_TRACES", "false"));
    assertFalse(fromEnv.captureDependencies());
    assertFalse(fromEnv.keepSlowTraces());
    assertTrue(ApiLensConfig.fromEnv(Map.of("APILENS_API_KEY", "test")).captureDependencies());
  }

  @Test
  void theDatabaseIsReadFromTheJdbcUrl() {
    assertEquals("orders", ApiLensJdbcTracing.databaseFromUrl("jdbc:postgresql://db:5432/orders?user=u&password=p"));
    assertEquals("shop", ApiLensJdbcTracing.databaseFromUrl("jdbc:mysql://user:pw@db/shop"));
    assertEquals("crm", ApiLensJdbcTracing.databaseFromUrl("jdbc:sqlserver://db:1433;encrypt=true;databaseName=crm"));
    assertEquals("ORCL", ApiLensJdbcTracing.databaseFromUrl("jdbc:oracle:thin:@db:1521:ORCL"));
    assertEquals("sales", ApiLensJdbcTracing.databaseFromUrl("jdbc:oracle:thin:@//db:1521/sales"));
    assertEquals("mem1", ApiLensJdbcTracing.databaseFromUrl("jdbc:h2:mem:mem1;DB_CLOSE_DELAY=-1"));
    assertEquals("app.db", ApiLensJdbcTracing.databaseFromUrl("jdbc:sqlite:/var/data/app.db"));
    assertEquals("", ApiLensJdbcTracing.databaseFromUrl("jdbc:postgresql://db:5432"));
    assertEquals("", ApiLensJdbcTracing.databaseFromUrl("not a jdbc url"));
    assertEquals("", ApiLensJdbcTracing.databaseFromUrl(null));
  }
}
