package ai.apilens.llm;

import ai.apilens.ApiLensClient;
import ai.apilens.ApiLensConfig;
import com.sun.net.httpserver.HttpServer;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CopyOnWriteArrayList;

/** Shared helpers for the LLM call tests: a client that keeps what it is given, and a local provider. */
public final class LlmTestSupport {
  private LlmTestSupport() {}

  /** A client that records every LLM call in its wire form instead of sending it. */
  public static final class RecordingClient extends ApiLensClient {
    private final List<LlmCallRecord> records = new CopyOnWriteArrayList<>();

    public RecordingClient(Map<String, String> llmHosts) {
      this(llmHosts, builder -> { });
    }

    /** A recording client whose config {@code customize} adjusts (e.g. turns content capture on). */
    public RecordingClient(Map<String, String> llmHosts, java.util.function.Consumer<ApiLensConfig.Builder> customize) {
      super(config(llmHosts, customize));
      stop();
    }

    private static ApiLensConfig config(Map<String, String> llmHosts,
        java.util.function.Consumer<ApiLensConfig.Builder> customize) {
      ApiLensConfig.Builder builder = ApiLensConfig.builder()
          .apiKey("test")
          .appId("orders-api")
          .environment("staging")
          .baseUrl("http://127.0.0.1:9/v1")
          .sendHeartbeat(false)
          .sendMetadata(false)
          .captureResources(false)
          .registerShutdownHook(false)
          .flushInterval(Duration.ofHours(1))
          .llmHosts(llmHosts);
      customize.accept(builder);
      return builder.build();
    }

    @Override
    public void captureLlmCall(LlmCallRecord record) {
      records.add(record);
    }

    public List<Map<String, Object>> wires() {
      List<Map<String, Object>> out = new ArrayList<>();
      for (LlmCallRecord record : records) {
        out.add(record.toWire(config()));
      }
      return out;
    }

    public Map<String, Object> only() {
      List<Map<String, Object>> out = wires();
      if (out.size() != 1) {
        throw new AssertionError("expected one LLM call, got " + out.size() + ": " + out);
      }
      return out.get(0);
    }

    public void clear() {
      records.clear();
    }
  }

  /** A client instrumented for LLM capture, with {@code 127.0.0.1:port} as an OpenAI-compatible host. */
  public static RecordingClient instrumented(int providerPort) {
    RecordingClient client = new RecordingClient(Map.of("127.0.0.1:" + providerPort, "openai"));
    ApiLensLlm.instrument(client);
    return client;
  }

  /** A scripted response of the local provider. */
  public record Reply(int status, String contentType, List<byte[]> chunks) {
    public static Reply json(int status, String body) {
      return new Reply(status, "application/json", List.of(body.getBytes(StandardCharsets.UTF_8)));
    }

    /** Server-sent events, one chunk (flushed separately) per event. */
    public static Reply sse(String... events) {
      List<byte[]> chunks = new ArrayList<>();
      for (String event : events) {
        chunks.add((event + "\n\n").getBytes(StandardCharsets.UTF_8));
      }
      return new Reply(200, "text/event-stream", chunks);
    }

    public byte[] bytes() {
      int size = chunks.stream().mapToInt(c -> c.length).sum();
      byte[] out = new byte[size];
      int at = 0;
      for (byte[] chunk : chunks) {
        System.arraycopy(chunk, 0, out, at, chunk.length);
        at += chunk.length;
      }
      return out;
    }
  }

  /** A local stand-in for an LLM provider (or any host): answers every request with the current reply. */
  public static final class ProviderServer implements AutoCloseable {
    private final HttpServer server;
    private volatile Reply reply = Reply.json(200, "{}");
    private final List<String> requestBodies = new CopyOnWriteArrayList<>();
    private final List<Map<String, List<String>>> requestHeaders = new CopyOnWriteArrayList<>();

    private ProviderServer(HttpServer server) {
      this.server = server;
    }

    public static ProviderServer start() throws IOException {
      HttpServer http = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
      ProviderServer provider = new ProviderServer(http);
      http.createContext("/", exchange -> {
        provider.requestBodies.add(new String(exchange.getRequestBody().readAllBytes(), StandardCharsets.UTF_8));
        provider.requestHeaders.add(Map.copyOf(exchange.getRequestHeaders()));
        Reply current = provider.reply;
        exchange.getResponseHeaders().set("Content-Type", current.contentType());
        exchange.sendResponseHeaders(current.status(), current.chunks().size() == 1 ? current.bytes().length : 0);
        try (OutputStream out = exchange.getResponseBody()) {
          for (byte[] chunk : current.chunks()) {
            out.write(chunk);
            out.flush();
          }
        } catch (IOException ex) {
          // the client went away (an aborted stream)
        }
        exchange.close();
      });
      http.setExecutor(java.util.concurrent.Executors.newCachedThreadPool());
      http.start();
      return provider;
    }

    public void reply(Reply value) {
      this.reply = value;
    }

    public int port() {
      return server.getAddress().getPort();
    }

    public String url(String path) {
      return "http://127.0.0.1:" + port() + path;
    }

    public List<String> requestBodies() {
      return requestBodies;
    }

    public List<Map<String, List<String>>> requestHeaders() {
      return requestHeaders;
    }

    @Override
    public void close() {
      server.stop(0);
    }
  }

  /** Waits (up to 5 s) until {@code client} holds {@code n} calls. */
  public static void awaitCalls(RecordingClient client, int n) throws InterruptedException {
    long deadline = System.nanoTime() + Duration.ofSeconds(5).toNanos();
    while (client.wires().size() < n && System.nanoTime() < deadline) {
      Thread.sleep(10);
    }
  }

  /** One AWS event-stream message with string headers {@code :event-type} and {@code :message-type}. */
  public static byte[] eventMessage(String eventType, String payload) {
    ByteArrayOutputStream headers = new ByteArrayOutputStream();
    for (String[] header : new String[][] {{":event-type", eventType}, {":message-type", "event"},
        {":content-type", "application/json"}}) {
      byte[] name = header[0].getBytes(StandardCharsets.UTF_8);
      byte[] value = header[1].getBytes(StandardCharsets.UTF_8);
      headers.write(name.length);
      headers.writeBytes(name);
      headers.write(7);
      headers.write(value.length >> 8);
      headers.write(value.length & 0xff);
      headers.writeBytes(value);
    }
    byte[] h = headers.toByteArray();
    byte[] p = payload.getBytes(StandardCharsets.UTF_8);
    int total = 12 + h.length + p.length + 4;
    java.nio.ByteBuffer out = java.nio.ByteBuffer.allocate(total);
    out.putInt(total).putInt(h.length).putInt(0).put(h).put(p).putInt(0);
    return out.array();
  }
}
