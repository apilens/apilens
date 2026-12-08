package ai.apilens.http;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

import ai.apilens.ApiLensClient;
import ai.apilens.ApiLensConfig;
import ai.apilens.TraceContext;
import com.sun.net.httpserver.HttpServer;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.util.List;
import java.util.concurrent.CopyOnWriteArrayList;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.web.client.RestClient;
import org.springframework.web.client.RestTemplate;
import org.springframework.web.reactive.function.client.WebClient;

/**
 * Every outbound integration sends the trace's sample rate in {@code tracestate} next to {@code
 * traceparent}, whose flag says whether this request's detail is kept (ADR 0018).
 */
class OutboundTracestateTest {
  private static final String TRACE_ID = "0af7651916cd43dd8448eb211c80319c";
  private static final String INCOMING = "00-" + TRACE_ID + "-b7ad6b7169203331-01";

  private HttpServer downstream;
  private final List<String> traceparents = new CopyOnWriteArrayList<>();
  private final List<List<String>> tracestates = new CopyOnWriteArrayList<>();
  private ApiLensClient client;
  private ApiLensHttpTracing tracing;

  @BeforeEach
  void setUp() throws IOException {
    downstream = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
    downstream.createContext("/", exchange -> {
      traceparents.add(String.valueOf(exchange.getRequestHeaders().getFirst("traceparent")));
      List<String> state = exchange.getRequestHeaders().get("tracestate");
      tracestates.add(state == null ? List.of() : List.copyOf(state));
      exchange.getRequestBody().readAllBytes();
      exchange.sendResponseHeaders(200, -1);
      exchange.close();
    });
    downstream.start();
    client = new ApiLensClient(ApiLensConfig.builder()
        .apiKey("test")
        .appId("orders-api")
        .environment("test")
        .baseUrl("http://127.0.0.1:9/v1")
        .sendHeartbeat(false)
        .sendMetadata(false)
        .build());
    client.stop();
    tracing = new ApiLensHttpTracing(client, "", "checkout", true);
  }

  @AfterEach
  void tearDown() {
    downstream.stop(0);
    client.shutdown();
  }

  private String url() {
    return "http://127.0.0.1:" + downstream.getAddress().getPort() + "/stock";
  }

  /** A request trace the filter sampled out at a root rate of 0.25. */
  private static TraceContext droppedTrace() {
    TraceContext trace = TraceContext.begin(INCOMING);
    trace.sampling(0.25, false);
    return trace;
  }

  private void assertSent(String flag, String tracestate) {
    assertEquals(1, traceparents.size());
    assertTrue(traceparents.get(0).matches("00-" + TRACE_ID + "-[0-9a-f]{16}-" + flag), traceparents.get(0));
    assertEquals(List.of(tracestate), tracestates.get(0), "one tracestate header, ours first");
  }

  @Test
  void restTemplate() {
    RestTemplate restTemplate = new RestTemplate();
    restTemplate.getInterceptors().add(new ApiLensClientHttpRequestInterceptor(tracing));
    try (TraceContext.Scope ignored = droppedTrace().makeCurrent()) {
      restTemplate.getForEntity(url(), String.class);
    }
    assertSent("00", "apilens=r:0.25");
  }

  @Test
  void restClientKeepsTheCallersOtherMembers() {
    RestClient restClient = RestClient.builder()
        .requestInterceptor(new ApiLensClientHttpRequestInterceptor(tracing))
        .build();
    TraceContext trace = TraceContext.begin(INCOMING);
    trace.sampling(0.5, true);
    try (TraceContext.Scope ignored = trace.makeCurrent()) {
      restClient.get().uri(url()).header("tracestate", "vendor=x, apilens=r:0.9").retrieve().toBodilessEntity();
    }
    assertSent("01", "apilens=r:0.5,vendor=x");
  }

  @Test
  void webClient() {
    WebClient webClient = WebClient.builder().filter(new ApiLensExchangeFilterFunction(tracing)).build();
    TraceContext trace = droppedTrace();
    webClient.get().uri(url()).header("tracestate", "vendor=x").retrieve().toBodilessEntity()
        .contextWrite(context -> context.put(TraceContext.class, trace))
        .block(Duration.ofSeconds(10));
    assertSent("00", "apilens=r:0.25,vendor=x");
  }

  @Test
  void javaHttpClient() throws Exception {
    HttpClient httpClient = ApiLensHttpClient.wrap(HttpClient.newHttpClient(), tracing);
    try (TraceContext.Scope ignored = droppedTrace().makeCurrent()) {
      httpClient.send(HttpRequest.newBuilder(URI.create(url())).header("tracestate", "vendor=x").build(),
          HttpResponse.BodyHandlers.discarding());
    }
    assertSent("00", "apilens=r:0.25,vendor=x");
  }

  @Test
  void okHttp() throws Exception {
    OkHttpClient ok = new OkHttpClient.Builder().addInterceptor(new ApiLensOkHttpInterceptor(tracing)).build();
    try (TraceContext.Scope ignored = droppedTrace().makeCurrent();
        Response response = ok.newCall(new Request.Builder().url(url()).header("tracestate", "vendor=x").build())
            .execute()) {
      assertEquals(200, response.code());
    }
    assertSent("00", "apilens=r:0.25,vendor=x");
  }

  @Test
  void aTraceTheFilterHasNotDecidedCountsAsKeptAtRateOne() {
    RestTemplate restTemplate = new RestTemplate();
    restTemplate.getInterceptors().add(new ApiLensClientHttpRequestInterceptor(tracing));
    try (TraceContext.Scope ignored = TraceContext.begin(INCOMING).makeCurrent()) {
      restTemplate.getForEntity(url(), String.class);
    }
    assertSent("01", "apilens=r:1");
  }
}
