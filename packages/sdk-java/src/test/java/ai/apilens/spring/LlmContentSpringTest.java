package ai.apilens.spring;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

import ai.apilens.ApiLensClient;
import ai.apilens.http.ApiLensClientHttpRequestInterceptor;
import ai.apilens.http.ApiLensExchangeFilterFunction;
import ai.apilens.http.ApiLensHttpTracing;
import ai.apilens.llm.ApiLensLlm;
import ai.apilens.llm.LlmTestSupport;
import ai.apilens.llm.LlmTestSupport.ProviderServer;
import ai.apilens.llm.LlmTestSupport.RecordingClient;
import ai.apilens.llm.LlmTestSupport.Reply;
import jakarta.servlet.http.HttpServletResponse;
import java.time.Duration;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.boot.autoconfigure.ImportAutoConfiguration;
import org.springframework.context.annotation.AnnotationConfigApplicationContext;
import org.springframework.core.env.MapPropertySource;
import org.springframework.mock.http.server.reactive.MockServerHttpRequest;
import org.springframework.mock.web.MockHttpServletRequest;
import org.springframework.mock.web.MockHttpServletResponse;
import org.springframework.mock.web.server.MockServerWebExchange;
import org.springframework.web.client.RestTemplate;
import org.springframework.web.reactive.function.client.WebClient;

/** Opt-in LLM content follows the request's sample decision in the servlet and WebFlux filters. */
class LlmContentSpringTest {
  private static final String CHAT_REQUEST = "{\"model\":\"gpt-4o\",\"messages\":[{\"role\":\"user\",\"content\":\"hi\"}]}";
  private static final String CHAT_RESPONSE = "{\"id\":\"chatcmpl-9\",\"model\":\"gpt-4o-2024-08-06\","
      + "\"choices\":[{\"finish_reason\":\"stop\",\"message\":{\"content\":\"ok\"}}],"
      + "\"usage\":{\"prompt_tokens\":7,\"completion_tokens\":1}}";

  private ProviderServer provider;
  private RecordingClient client;

  @BeforeEach
  void setUp() throws Exception {
    provider = ProviderServer.start();
    provider.reply(Reply.json(200, CHAT_RESPONSE));
    client = new RecordingClient(Map.of("127.0.0.1:" + provider.port(), "openai"), b -> b.captureLlmContent(true));
    ApiLensLlm.instrument(client);
  }

  @AfterEach
  void tearDown() {
    ApiLensLlm.uninstrument();
    provider.close();
  }

  @Test
  void mvcContentFollowsTheSampleDecision() throws Exception {
    for (double rate : new double[] {1.0, 0.0}) {
      client.clear();
      ApiLensSpringOptions options = ApiLensSpringOptions.builder().sampleRate(rate).build();
      ApiLensSpringFilter filter = new ApiLensSpringFilter(client, options);
      RestTemplate rest = new RestTemplate();
      rest.getInterceptors().add(new ApiLensClientHttpRequestInterceptor(
          new ApiLensHttpTracing(client, options.environment(), options.serviceName(), options.captureSpans())));
      filter.doFilter(new MockHttpServletRequest("POST", "/chat"), new MockHttpServletResponse(), (req, res) -> {
        rest.postForObject(provider.url("/v1/chat/completions"), CHAT_REQUEST, String.class);
        ((HttpServletResponse) res).setStatus(200);
      });
      Map<String, Object> wire = client.only();
      assertEquals("request", wire.get("attribution"), "the call is sent whatever the decision");
      assertEquals(rate > 0, wire.containsKey("content"), "sampleRate=" + rate);
    }
  }

  @Test
  void anErrorDoesNotBringBackContentOfARequestSampledOutAtRequestTime() throws Exception {
    ApiLensSpringOptions options = ApiLensSpringOptions.builder().sampleRate(0.0).build();
    ApiLensSpringFilter filter = new ApiLensSpringFilter(client, options);
    RestTemplate rest = new RestTemplate();
    rest.getInterceptors().add(new ApiLensClientHttpRequestInterceptor(
        new ApiLensHttpTracing(client, options.environment(), options.serviceName(), options.captureSpans())));
    filter.doFilter(new MockHttpServletRequest("POST", "/chat"), new MockHttpServletResponse(), (req, res) -> {
      rest.postForObject(provider.url("/v1/chat/completions"), CHAT_REQUEST, String.class);
      ((HttpServletResponse) res).setStatus(503);
    });
    // The request is kept (errors are never sampled out), but sampleRate 0 decided "out" when the
    // request started: no content was built for its calls (A4).
    Map<String, Object> wire = client.only();
    assertEquals("request", wire.get("attribution"));
    assertFalse(wire.containsKey("content"));
  }

  @Test
  void webFluxContentFollowsTheSampleDecision() throws Exception {
    for (double rate : new double[] {1.0, 0.0}) {
      client.clear();
      ApiLensWebFilter filter = new ApiLensWebFilter(client, ApiLensSpringOptions.builder().sampleRate(rate).build());
      WebClient web = WebClient.builder().filter(new ApiLensExchangeFilterFunction(
          new ApiLensHttpTracing(client, "", "", true))).build();
      MockServerWebExchange exchange = MockServerWebExchange.from(MockServerHttpRequest.get("/chat").build());
      filter.filter(exchange, ex -> web.post().uri(provider.url("/v1/chat/completions")).bodyValue(CHAT_REQUEST)
          .retrieve().bodyToMono(String.class).then()).block(Duration.ofSeconds(5));
      LlmTestSupport.awaitCalls(client, 1);
      Map<String, Object> wire = client.only();
      assertEquals("request", wire.get("attribution"));
      assertEquals(rate > 0, wire.containsKey("content"), "sampleRate=" + rate);
    }
  }

  @Test
  void thePropertyTurnsItOn() {
    ApiLensLlm.uninstrument();
    try (AnnotationConfigApplicationContext context = context(Map.of("apilens.capture-llm-content", "true"))) {
      assertTrue(context.getBean(ApiLensClient.class).config().captureLlmContent());
    }
    try (AnnotationConfigApplicationContext context = context(Map.of())) {
      assertFalse(context.getBean(ApiLensClient.class).config().captureLlmContent());
    }
    ApiLensProperties properties = new ApiLensProperties();
    properties.setApiKey("k");
    properties.setRedactBodyFields(List.of("x"));
    assertFalse(properties.toClientConfig().captureLlmContent());
    properties.setCaptureLlmContent(true);
    assertTrue(properties.toClientConfig().captureLlmContent());
  }

  private static AnnotationConfigApplicationContext context(Map<String, Object> extra) {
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
    context.register(Config.class);
    context.refresh();
    return context;
  }

  @ImportAutoConfiguration({
      ApiLensAutoConfiguration.class, ApiLensHttpClientAutoConfiguration.class, ApiLensLlmAutoConfiguration.class})
  static class Config {}
}
