package ai.apilens.spring;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertInstanceOf;
import static org.junit.jupiter.api.Assertions.assertNull;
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
import org.springframework.scheduling.concurrent.ThreadPoolTaskExecutor;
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
      // No competing TaskDecorator bean: Spring Boot would drop the app's own.
      assertTrue(context.getBeansOfType(TaskDecorator.class).isEmpty());
      assertInstanceOf(ApiLensLlmAutoConfiguration.ApiLensTaskDecorator.class,
          decorator(context.getBean(ThreadPoolTaskExecutor.class)));
      OkHttpClient ok = context.getBean("okHttpClient", OkHttpClient.class);
      assertTrue(ok.interceptors().stream().anyMatch(ApiLensOkHttpInterceptor.class::isInstance));
      // A subclass is left as it is.
      assertInstanceOf(Config.CustomOkHttp.class, context.getBean("customOkHttp"));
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
  void anAppTaskDecoratorIsKeptAndComposed() throws Exception {
    try (AnnotationConfigApplicationContext context = context(Map.of(), AppDecoratorConfig.class)) {
      assertSame(AppDecoratorConfig.DECORATOR, context.getBean(TaskDecorator.class));
      ThreadPoolTaskExecutor executor = context.getBean(ThreadPoolTaskExecutor.class);
      AppDecoratorConfig.RAN.set(0);
      executor.submit(() -> { }).get(5, TimeUnit.SECONDS);
      // The app's decorator still runs, inside the API Lens one.
      assertEquals(1, AppDecoratorConfig.RAN.get());
      assertInstanceOf(ApiLensLlmAutoConfiguration.ApiLensTaskDecorator.class, decorator(executor));
    }
  }

  @Test
  void captureOffLeavesOkHttpAndExecutorsAlone() {
    try (AnnotationConfigApplicationContext context =
        context(Map.of("apilens.capture-llm-calls", "false"), Config.class)) {
      OkHttpClient ok = context.getBean("okHttpClient", OkHttpClient.class);
      assertTrue(ok.interceptors().isEmpty());
      assertNull(decorator(context.getBean(ThreadPoolTaskExecutor.class)));
    }
  }

  @Test
  void theOkHttpBeanInterceptorAddsNoTraceparentToOtherHosts() throws Exception {
    try (AnnotationConfigApplicationContext context = context(Map.of(), Config.class)) {
      OkHttpClient ok = context.getBean("okHttpClient", OkHttpClient.class);
      ai.apilens.TraceContext trace = ai.apilens.TraceContext.begin("");
      try (ai.apilens.TraceContext.Scope ignored = trace.makeCurrent();
          okhttp3.Response response = ok.newCall(new okhttp3.Request.Builder()
              .url("http://localhost:" + provider.port() + "/other").build()).execute()) {
        response.body().string();
      }
      assertNull(provider.requestHeaders().get(0).get("Traceparent"));
    }
  }

  @Test
  void anSseEmitterRequestStampsItsCallsWhenItEndsNotWhenTheHandlerReturns() throws Exception {
    ApiLensSpringOptions options = ApiLensSpringOptions.builder().build();
    ApiLensSpringFilter filter = new ApiLensSpringFilter(client, options);
    RestTemplate rest = restTemplate(options);
    ExecutorService pool = ai.apilens.llm.ApiLensExecutors.wrap(Executors.newSingleThreadExecutor());
    java.util.concurrent.CountDownLatch called = new java.util.concurrent.CountDownLatch(1);
    try {
      SseController controller = new SseController(() -> pool.execute(() -> {
        rest.postForObject(provider.url("/v1/chat/completions"), CHAT_REQUEST, String.class);
        called.countDown();
      }));
      org.springframework.test.web.servlet.MockMvc mvc =
          org.springframework.test.web.servlet.setup.MockMvcBuilders.standaloneSetup(controller).addFilters(filter).build();
      org.springframework.test.web.servlet.MvcResult result = mvc.perform(
          org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get("/events")).andReturn();
      assertTrue(result.getRequest().isAsyncStarted());
      assertTrue(called.await(5, TimeUnit.SECONDS));
      // The handler returned, the stream is still open: the call is the request's, held.
      assertTrue(client.wires().isEmpty(), client.wires().toString());
      controller.emitter.complete();
      result.getAsyncResult(5000);
      mvc.perform(org.springframework.test.web.servlet.request.MockMvcRequestBuilders.asyncDispatch(result));
      LlmTestSupport.awaitCalls(client, 1);
      Map<String, Object> wire = client.only();
      assertEquals("request", wire.get("attribution"));
      assertEquals("/events", wire.get("path"));
      assertEquals(false, wire.get("after_response"));
    } finally {
      pool.shutdownNow();
    }
  }

  @Test
  void anAsyncRequestWhoseCaptureFailsStillSendsItsCalls() throws Exception {
    ApiLensSpringOptions options = ApiLensSpringOptions.builder().build();
    ApiLensConsumerResolver broken = (request, response) -> {
      throw new IllegalStateException("resolver bug");
    };
    ApiLensSpringFilter filter = new ApiLensSpringFilter(client, options, broken);
    RestTemplate rest = restTemplate(options);
    ExecutorService pool = ai.apilens.llm.ApiLensExecutors.wrap(Executors.newSingleThreadExecutor());
    java.util.concurrent.CountDownLatch called = new java.util.concurrent.CountDownLatch(1);
    try {
      SseController controller = new SseController(() -> pool.execute(() -> {
        rest.postForObject(provider.url("/v1/chat/completions"), CHAT_REQUEST, String.class);
        called.countDown();
      }));
      org.springframework.test.web.servlet.MockMvc mvc =
          org.springframework.test.web.servlet.setup.MockMvcBuilders.standaloneSetup(controller).addFilters(filter).build();
      org.springframework.test.web.servlet.MvcResult result = mvc.perform(
          org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get("/events")).andReturn();
      assertTrue(called.await(5, TimeUnit.SECONDS));
      controller.emitter.complete();
      result.getAsyncResult(5000);
      mvc.perform(org.springframework.test.web.servlet.request.MockMvcRequestBuilders.asyncDispatch(result));
      LlmTestSupport.awaitCalls(client, 1);
      // Not lost: sent unattributed, as any call of a request that was not captured.
      assertEquals("none", client.only().get("attribution"));
    } finally {
      pool.shutdownNow();
    }
  }

  @Test
  void anExecutorTheClientDependsOnDoesNotMakeACircle() {
    // The post-processor must not look the client up while the executor is being created.
    try (AnnotationConfigApplicationContext context = context(Map.of(), ClientNeedsExecutorConfig.class)) {
      assertInstanceOf(ApiLensLlmAutoConfiguration.ApiLensTaskDecorator.class,
          decorator(context.getBean(ThreadPoolTaskExecutor.class)));
    }
  }

  @Test
  void theDecoratorOnlyRunsTheAppsOneWhileCaptureIsOff() {
    ApiLensLlm.uninstrument();
    Runnable task = () -> { };
    Runnable appDecorated = () -> { };
    TaskDecorator decorator = new ApiLensLlmAutoConfiguration.ApiLensTaskDecorator(runnable -> appDecorated);
    assertSame(appDecorated, decorator.decorate(task));
  }

  @ImportAutoConfiguration({
      ApiLensAutoConfiguration.class, ApiLensHttpClientAutoConfiguration.class, ApiLensLlmAutoConfiguration.class})
  static class ClientNeedsExecutorConfig {
    @Bean
    ThreadPoolTaskExecutor applicationTaskExecutor() {
      return new ThreadPoolTaskExecutor();
    }

    @Bean(destroyMethod = "shutdown")
    ApiLensClient apiLensClient(ThreadPoolTaskExecutor executor) {
      return new ApiLensClient(ai.apilens.ApiLensConfig.builder().apiKey("k").baseUrl("http://127.0.0.1:9/v1")
          .sendHeartbeat(false).sendMetadata(false).captureResources(false).registerShutdownHook(false).build());
    }
  }

  @org.springframework.web.bind.annotation.RestController
  static class SseController {
    private final Runnable onRequest;
    volatile org.springframework.web.servlet.mvc.method.annotation.SseEmitter emitter;

    SseController(Runnable onRequest) {
      this.onRequest = onRequest;
    }

    @org.springframework.web.bind.annotation.GetMapping("/events")
    org.springframework.web.servlet.mvc.method.annotation.SseEmitter events() {
      emitter = new org.springframework.web.servlet.mvc.method.annotation.SseEmitter(10_000L);
      onRequest.run();
      return emitter;
    }
  }

  private static TaskDecorator decorator(Object executor) {
    java.lang.reflect.Field field = org.springframework.util.ReflectionUtils.findField(
        executor.getClass(), "taskDecorator", TaskDecorator.class);
    org.springframework.util.ReflectionUtils.makeAccessible(field);
    return (TaskDecorator) org.springframework.util.ReflectionUtils.getField(field, executor);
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

    @Bean
    CustomOkHttp customOkHttp() {
      return new CustomOkHttp();
    }

    @Bean
    ThreadPoolTaskExecutor applicationTaskExecutor() {
      return new ThreadPoolTaskExecutor();
    }

    static class CustomOkHttp extends OkHttpClient {}
  }

  @ImportAutoConfiguration({
      ApiLensAutoConfiguration.class, ApiLensHttpClientAutoConfiguration.class, ApiLensLlmAutoConfiguration.class})
  static class AppDecoratorConfig {
    static final java.util.concurrent.atomic.AtomicInteger RAN = new java.util.concurrent.atomic.AtomicInteger();
    static final TaskDecorator DECORATOR = runnable -> () -> {
      RAN.incrementAndGet();
      runnable.run();
    };

    @Bean
    TaskDecorator appDecorator() {
      return DECORATOR;
    }

    @Bean
    ThreadPoolTaskExecutor applicationTaskExecutor(TaskDecorator decorator) {
      ThreadPoolTaskExecutor executor = new ThreadPoolTaskExecutor();
      executor.setTaskDecorator(decorator);
      return executor;
    }
  }
}
