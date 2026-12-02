package ai.apilens.aws;

import static org.junit.jupiter.api.Assertions.assertArrayEquals;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;

import ai.apilens.llm.ApiLensLlm;
import ai.apilens.llm.LlmTestSupport.RecordingClient;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.io.ByteArrayInputStream;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import software.amazon.awssdk.core.RequestOverrideConfiguration;
import software.amazon.awssdk.core.SdkField;
import software.amazon.awssdk.core.SdkRequest;
import software.amazon.awssdk.core.interceptor.ExecutionAttributes;
import software.amazon.awssdk.core.interceptor.InterceptorContext;
import software.amazon.awssdk.core.sync.RequestBody;
import software.amazon.awssdk.http.SdkHttpMethod;
import software.amazon.awssdk.http.SdkHttpRequest;
import software.amazon.awssdk.http.SdkHttpResponse;

/** Opt-in content capture through the AWS SDK interceptor: the marshalled Converse body is read, not consumed. */
class BedrockContentTest {
  private static final ObjectMapper JSON = new ObjectMapper();
  private static final String REQUEST = "{\"messages\":[{\"role\":\"user\",\"content\":[{\"text\":\"Hi, I am bob@corp.com\"}]}]}";
  private static final String RESPONSE = "{\"output\":{\"message\":{\"role\":\"assistant\",\"content\":[{\"text\":\"Hello\"}]}},"
      + "\"stopReason\":\"end_turn\",\"usage\":{\"inputTokens\":5,\"outputTokens\":1}}";

  @AfterEach
  void tearDown() {
    ApiLensLlm.uninstrument();
  }

  @Test
  void converseContentFromTheSyncRequestBody() throws Exception {
    RecordingClient client = new RecordingClient(Map.of(), b -> b.captureLlmContent(true));
    ApiLensLlm.instrument(client);
    byte[] request = REQUEST.getBytes(StandardCharsets.UTF_8);
    Map<String, Object> wire = run(client, request);
    JsonNode content = JSON.valueToTree(wire.get("content"));
    assertEquals(JSON.readTree("{\"messages\":[{\"role\":\"user\",\"text\":\"Hi, I am [redacted]\"}],"
        + "\"reply\":{\"role\":\"assistant\",\"text\":\"Hello\"},\"truncated\":false}"), content);
  }

  @Test
  void contentOffReadsNothing() throws Exception {
    RecordingClient client = new RecordingClient(Map.of());
    ApiLensLlm.instrument(client);
    Map<String, Object> wire = run(client, REQUEST.getBytes(StandardCharsets.UTF_8));
    assertFalse(wire.containsKey("content"));
  }

  private static Map<String, Object> run(RecordingClient client, byte[] request) throws Exception {
    ApiLensBedrockInterceptor interceptor = new ApiLensBedrockInterceptor();
    ExecutionAttributes attributes = new ExecutionAttributes();
    RequestBody body = RequestBody.fromBytes(request);
    InterceptorContext context = InterceptorContext.builder()
        .request(new Request())
        .httpRequest(SdkHttpRequest.builder().protocol("https").host("bedrock-runtime.us-east-1.amazonaws.com")
            .encodedPath("/model/amazon.nova-lite-v1%3A0/converse").method(SdkHttpMethod.POST)
            .putHeader("Content-Type", "application/json")
            .putHeader("Content-Length", String.valueOf(request.length))
            .build())
        .requestBody(body)
        .build();
    interceptor.beforeExecution(context, attributes);
    interceptor.beforeTransmission(context, attributes);
    // The SDK still sends every byte.
    try (InputStream sent = body.contentStreamProvider().newStream()) {
      assertArrayEquals(request, sent.readAllBytes());
    }
    byte[] response = RESPONSE.getBytes(StandardCharsets.UTF_8);
    InterceptorContext responded = context.toBuilder()
        .httpResponse(SdkHttpResponse.builder().statusCode(200).putHeader("Content-Type", "application/json").build())
        .responseBody(new ByteArrayInputStream(response)).build();
    try (InputStream in = interceptor.modifyHttpResponseContent(responded, attributes).orElseThrow()) {
      assertArrayEquals(response, in.readAllBytes());
    }
    interceptor.afterExecution(responded, attributes);
    return client.only();
  }

  private static final class Request extends SdkRequest {
    @Override
    public Optional<? extends RequestOverrideConfiguration> overrideConfiguration() {
      return Optional.empty();
    }

    @Override
    public Builder toBuilder() {
      throw new UnsupportedOperationException();
    }

    @Override
    public List<SdkField<?>> sdkFields() {
      return List.of();
    }
  }
}
