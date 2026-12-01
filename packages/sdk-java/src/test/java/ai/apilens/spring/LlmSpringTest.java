package ai.apilens.spring;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertInstanceOf;
import static org.junit.jupiter.api.Assertions.assertSame;
import static org.junit.jupiter.api.Assertions.assertTrue;

import ai.apilens.ApiLensClient;
import ai.apilens.ApiLensConsumers;
import ai.apilens.http.ApiLensClientHttpRequestInterceptor;
import ai.apilens.http.ApiLensExchangeFilterFunction;
import ai.apilens.http.ApiLensHttpTracing;
import ai.apilens.http.ApiLensOkHttpInterceptor;
import ai.apilens.llm.ApiLensLlm;
import ai.apilens.llm.LlmTestSupport;
import ai.apilens.llm.LlmTestSupport.ProviderServer;
import ai.apilens.llm.LlmTestSupport.RecordingClient;
import ai.apilens.llm.LlmTestSupport.Reply;
import jakarta.servlet.FilterChain;
import jakarta.servlet.http.HttpServletResponse;
import java.time.Duration;
import java.util.HashMap;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import okhttp3.OkHttpClient;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.boot.autoconfigure.ImportAutoConfiguration;
import org.springframework.context.annotation.AnnotationConfigApplicationContext;
import org.springframework.context.annotation.Bean;
import org.springframework.core.env.MapPropertySource;
import org.springframework.core.task.TaskDecorator;
import org.springframework.mock.http.server.reactive.MockServerHttpRequest;
import org.springframework.mock.web.MockHttpServletRequest;
import org.springframework.mock.web.MockHttpServletResponse;
import org.springframework.mock.web.server.MockServerWebExchange;
import org.springframework.web.client.RestTemplate;
import org.springframework.web.reactive.function.client.WebClient;

/** LLM calls made while a Spring request is captured carry its endpoint and consumer. */
class LlmSpringTest {
  private static final String CHAT_REQUEST = "{\"model\":\"gpt-4o\",\"messages\":[]}";
  private static final String CHAT_RESPONSE = "{\"id\":\"chatcmpl-9\",\"model\":\"gpt-4o-2024-08-06\","
      + "\"choices\":[{\"finish_reason\":\"stop\",\"message\":{\"content\":\"ok\"}}],"
      + "\"usage\":{\"prompt_tokens\":7,\"completion_tokens\":1}}";

  private ProviderServer provider;
  private RecordingClient client;

  @BeforeEach
  void setUp() throws Exception {
    provider = ProviderServer.start();
    provider.reply(Reply.json(200, CHAT_RESPONSE));
    client = LlmTestSupport.instrumented(provider.port());
  }

  @AfterEach
  void tearDown() {
    ApiLensLlm.uninstrument();
    provider.close();
  }

  private RestTemplate restTemplate(ApiLensSpringOptions options) {
    RestTemplate rest = new RestTemplate();
    rest.getInterceptors().add(new ApiLensClientHttpRequestInterceptor(
        new ApiLensHttpTracing(client, options.environment(), options.serviceName(), options.captureSpans())));
    return rest;
  }

  @Test
  void mvcRequestStampsItsCallsWithTheEndpointAndTheConsumerSetAfterTheCall() throws Exception {
    // Sampled out: the request's detail is dropped, its LLM calls are not (never sampled).
    ApiLensSpringOptions options = ApiLensSpringOptions.builder().sampleRate(0.0).environment("staging").build();
    ApiLensSpringFilter filter = new ApiLensSpringFilter(client, options);
    RestTemplate rest = restTemplate(options);
    MockHttpServletRequest request = new MockHttpServletRequest("POST", "/summarize/42");
    request.setAttribute("org.springframework.web.servlet.HandlerMapping.bestMatchingPattern", "/summarize/{id}");
    FilterChain chain = (req, res) -> {
      rest.postForObject(provider.url("/v1/chat/completions"), CHAT_REQUEST, String.class);
      assertTrue(client.wires().isEmpty(), "held until the request is captured");
      ApiLensConsumers.setConsumer("acme", "Acme Inc", "enterprise");
      ((HttpServletResponse) res).setStatus(200);
    };
    filter.doFilter(request, new MockHttpServletResponse(), chain);

    Map<String, Object> wire = client.only();
    assertEquals("request", wire.get("attribution"));
    assertEquals("POST", wire.get("method"));
    assertEquals("/summarize/{id}", wire.get("path"));
    assertEquals("acme", wire.get("consumer_id"));
    assertEquals("Acme Inc", wire.get("consumer_name"));
    assertEquals("enterprise", wire.get("consumer_group"));
    assertEquals("orders-api", wire.get("app_id"));
    assertEquals("staging", wire.get("environment"));
    assertFalse(String.valueOf(wire.get("trace_id")).isEmpty());
    // The call row shares the outbound span's ids.
    assertFalse(String.valueOf(wire.getOrDefault("span_id", "")).isEmpty());
  }

  @Test
  void mvcCallsOnAWorkerThreadKeepTheRequest() throws Exception {
    ApiLensSpringOptions options = ApiLensSpringOptions.builder().build();
    ApiLensSpringFilter filter = new ApiLensSpringFilter(client, options);
    RestTemplate rest = restTemplate(options);
    ExecutorService pool = ai.apilens.llm.ApiLensExecutors.wrap(Executors.newSingleThreadExecutor());
    try {
      MockHttpServletRequest request = new MockHttpServletRequest("GET", "/fanout");
      filter.doFilter(request, new MockHttpServletResponse(), (req, res) -> {
        try {
          pool.submit(() -> rest.postForObject(provider.url("/v1/chat/completions"), CHAT_REQUEST, String.class))
              .get(5, TimeUnit.SECONDS);
        } catch (Exception ex) {
          throw new IllegalStateException(ex);
        }
      });
      Map<String, Object> wire = client.only();
      assertEquals("request", wire.get("attribution"));
      assertEquals("/fanout", wire.get("path"));
    } finally {
      pool.shutdownNow();
    }
  }

  @Test
  void anExcludedRequestsCallsAreUnattributed() throws Exception {
    ApiLensSpringOptions options = ApiLensSpringOptions.builder().build();
    ApiLensSpringFilter filter = new ApiLensSpringFilter(client, options);
    RestTemplate rest = restTemplate(options);
    filter.doFilter(new MockHttpServletRequest("GET", "/healthz"), new MockHttpServletResponse(),
        (req, res) -> rest.postForObject(provider.url("/v1/chat/completions"), CHAT_REQUEST, String.class));
    assertEquals("none", client.only().get("attribution"));
  }

  @Test
  void webFluxRequestStampsItsCalls() throws Exception {
    ApiLensSpringOptions options = ApiLensSpringOptions.builder().build();
    ApiLensWebFilter filter = new ApiLensWebFilter(client, options);
    WebClient web = WebClient.builder().filter(new ApiLensExchangeFilterFunction(
        new ApiLensHttpTracing(client, "", "", true))).build();
    MockServerWebExchange exchange = MockServerWebExchange.from(MockServerHttpRequest.get("/chat").build());
    filter.filter(exchange, ex -> {
      ApiLensWebFilter.setConsumer(ex, "acme");
      return web.post().uri(provider.url("/v1/chat/completions")).bodyValue(CHAT_REQUEST).retrieve()
          .bodyToMono(String.class).then();
    }).block(Duration.ofSeconds(5));
    // doFinally (where the filter captures the request) runs after block() returns.
    LlmTestSupport.awaitCalls(client, 1);
    Map<String, Object> wire = client.only();
    assertEquals("request", wire.get("attribution"));
    assertEquals("GET", wire.get("method"));
    assertEquals("/chat", wire.get("path"));
    assertEquals("acme", wire.get("consumer_id"));
    assertEquals(ApiLensWebFilter.traceContext(exchange).traceId(), wire.get("trace_id"));
  }

  // ---- auto-configuration ---------------------------------------------------------

  @Test
  void autoConfigurationInstrumentsTheClientExecutorsAndOkHttp() {
    ApiLensLlm.uninstrument();
    try (AnnotationConfigApplicationContext context = context(Map.of(), Config.class)) {
      assertTrue(ApiLensLlm.isInstrumented());
      assertEquals(1, context.getBeansOfType(TaskDecorator.class).size());
      OkHttpClient ok = context.getBean(OkHttpClient.class);
      assertTrue(ok.interceptors().stream().anyMatch(ApiLensOkHttpInterceptor.class::isInstance));
    }
    // Closing the context stops capture.
    assertFalse(ApiLensLlm.isInstrumented());
  }

  @Test
  void captureLlmCallsOffInstrumentsNothing() {
    ApiLensLlm.uninstrument();
    try (AnnotationConfigApplicationContext context =
        context(Map.of("apilens.capture-llm-calls", "false"), Config.class)) {
      assertFalse(ApiLensLlm.isInstrumented());
    }
  }

  @Test
  void anAppTaskDecoratorIsKept() {
    try (AnnotationConfigApplicationContext context = context(Map.of(), AppDecoratorConfig.class)) {
      assertSame(AppDecoratorConfig.DECORATOR, context.getBean(TaskDecorator.class));
    }
  }

  @Test
  void llmHostsBindFromProperties() {
    ApiLensLlm.uninstrument();
    try (AnnotationConfigApplicationContext context =
        context(Map.of("apilens.llm-hosts[llm-gateway.internal:4000]", "litellm"), Config.class)) {
      ApiLensClient bean = context.getBean(ApiLensClient.class);
      assertEquals(Map.of("llm-gateway.internal:4000", "litellm"), bean.config().llmHosts());
      assertInstanceOf(ApiLensLlmAutoConfiguration.LlmCallCapture.class, context.getBean("apiLensLlmCalls"));
    }
  }

  private static AnnotationConfigApplicationContext context(Map<String, Object> extra, Class<?> config) {
    Map<String, Object> properties = new HashMap<>(Map.of(
        "apilens.api-key", "test-key",
        "apilens.app-id", "orders-api",
        "apilens.base-url", "http://127.0.0.1:9/v1",
        "apilens.send-heartbeat", "false",
        "apilens.send-metadata", "false",
        "apilens.capture-resources", "false"));
    properties.putAll(extra);
    AnnotationConfigApplicationContext context = new AnnotationConfigApplicationContext();
    context.getEnvironment().getPropertySources().addFirst(new MapPropertySource("test", properties));
    context.register(config);
    context.refresh();
    return context;
  }

  @ImportAutoConfiguration({
      ApiLensAutoConfiguration.class, ApiLensHttpClientAutoConfiguration.class, ApiLensLlmAutoConfiguration.class})
  static class Config {
    @Bean
    OkHttpClient okHttpClient() {
      return new OkHttpClient();
    }
  }

  @ImportAutoConfiguration({
      ApiLensAutoConfiguration.class, ApiLensHttpClientAutoConfiguration.class, ApiLensLlmAutoConfiguration.class})
  static class AppDecoratorConfig {
    static final TaskDecorator DECORATOR = runnable -> runnable;

    @Bean
    TaskDecorator appDecorator() {
      return DECORATOR;
    }
  }
}
