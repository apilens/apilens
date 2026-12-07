package ai.apilens.http;

import ai.apilens.TraceContext;
import ai.apilens.llm.LlmCall;
import ai.apilens.llm.LlmHttp;
import ai.apilens.llm.LlmProviders;
import java.io.ByteArrayOutputStream;
import java.nio.ByteBuffer;
import java.util.concurrent.CancellationException;
import java.util.concurrent.atomic.AtomicBoolean;
import org.reactivestreams.Publisher;
import org.springframework.core.io.buffer.DataBuffer;
import org.springframework.http.client.reactive.ClientHttpRequest;
import org.springframework.http.client.reactive.ClientHttpRequestDecorator;
import org.springframework.web.reactive.function.BodyInserter;
import org.springframework.web.reactive.function.client.ClientRequest;
import org.springframework.web.reactive.function.client.ClientResponse;
import org.springframework.web.reactive.function.client.ExchangeFilterFunction;
import org.springframework.web.reactive.function.client.ExchangeFunction;
import reactor.core.publisher.Flux;
import reactor.core.publisher.Mono;

/**
 * Child {@code http} spans and {@code traceparent} propagation for {@code WebClient}. The trace is
 * read from the Reactor context the API Lens WebFilter writes, or from the calling thread when the
 * call is subscribed inside a servlet request. Spring Boot adds it to the auto-configured {@code
 * WebClient.Builder}.
 *
 * <p>A call to an LLM provider is also recorded as an LLM call (see {@link LlmHttp}): the request
 * body is copied as it is written and the response body as the app consumes it, without changing
 * either.
 */
public final class ApiLensExchangeFilterFunction implements ExchangeFilterFunction {
  private final ApiLensHttpTracing tracing;

  public ApiLensExchangeFilterFunction(ApiLensHttpTracing tracing) {
    this.tracing = tracing;
  }

  @Override
  public Mono<ClientResponse> filter(ClientRequest request, ExchangeFunction next) {
    return Mono.deferContextual(context -> {
      TraceContext trace = context.<TraceContext>getOrEmpty(TraceContext.class)
          .orElseGet(TraceContext::current);
      ApiLensHttpTracing.OutboundSpan span = tracing.start(trace, request.method().name(), request.url());
      LlmProviders.Target target = LlmHttp.target(request.url());
      if (span == null && target == null) {
        return next.exchange(request);
      }
      LlmCall llm = LlmHttp.begin(target, request.headers()::getFirst, null, trace,
          span == null ? "" : span.traceId(), span == null ? "" : span.spanId());
      boolean addTraceparent = span != null && !request.headers().containsKey("traceparent");
      ClientRequest sent = request;
      if (addTraceparent || llm != null) {
        // Rebuilt only when something changes: a traceparent to add, or an LLM body to copy.
        ClientRequest.Builder builder = ClientRequest.from(request);
        if (addTraceparent) {
          builder.header("traceparent", span.traceparent());
          String tracestate = span.tracestate(String.join(",", request.headers().getOrEmpty("tracestate")));
          builder.headers(headers -> headers.set("tracestate", tracestate));
        }
        if (llm != null) {
          builder.body(copyingBody(request.body(), llm));
        }
        sent = builder.build();
      }
      Mono<ClientResponse> exchange = llm == null ? next.exchange(sent) : capturing(next.exchange(sent));
      if (span != null) {
        exchange = exchange
            .doOnNext(response -> span.end(response.statusCode().value(), null))
            .doOnError(error -> span.end(0, error))
            // Cancelled before a response (e.g. a timeout upstream): record it as failed.
            .doOnCancel(() -> span.end(0, new CancellationException()));
      }
      if (llm != null) {
        AtomicBoolean responded = new AtomicBoolean();
        exchange = exchange
            .map(response -> {
              responded.set(true);
              return observe(response, llm);
            })
            .doOnError(llm::fail)
            // Cancelled before a response; after one, the body stream decides.
            .doOnCancel(() -> {
              if (!responded.get()) {
                llm.abort();
              }
            });
      }
      return exchange;
    });
  }

  /**
   * {@code exchange}, subscribed with nested capture off on the subscribing thread: a connector
   * over a wrapped {@code java.net.http.HttpClient} sends from inside the subscription and must not
   * record the call a second time.
   *
   * <p>Limit: the guard is a thread-local, so it holds only while the connector sends during the
   * subscribe call itself (Spring's {@code JdkClientHttpConnector} does for an in-memory body). If
   * the send happens later on another thread (a body written asynchronously), the wrapped client
   * records the same request too; both rows share the provider's response id, which ingest
   * deduplicates (best effort, per ingest replica). Marking the request instead is not possible
   * without a header that would also reach providers on other connectors.
   */
  private static Mono<ClientResponse> capturing(Mono<ClientResponse> exchange) {
    return Mono.fromDirect(subscriber -> {
      try (LlmHttp.Capturing ignored = LlmHttp.capturing()) {
        exchange.subscribe(subscriber);
      }
    });
  }

  /** The request's body inserter, copying what it writes (up to the cap) for the model and stream flag. */
  private static BodyInserter<?, ? super ClientHttpRequest> copyingBody(
      BodyInserter<?, ? super ClientHttpRequest> inserter, LlmCall llm) {
    return (outputMessage, context) -> inserter.insert(new ClientHttpRequestDecorator(outputMessage) {
      @Override
      public Mono<Void> writeWith(Publisher<? extends DataBuffer> body) {
        ByteArrayOutputStream copy = new ByteArrayOutputStream();
        java.util.function.Consumer<DataBuffer> keep = buffer -> {
          int n = buffer.readableByteCount();
          if (copy.size() + n <= LlmHttp.MAX_REQUEST_BYTES) {
            byte[] bytes = new byte[n];
            buffer.toByteBuffer(buffer.readPosition(), ByteBuffer.wrap(bytes), 0, n);
            copy.write(bytes, 0, n);
          }
        };
        if (body instanceof Mono<? extends DataBuffer> single) {
          // A Mono stays a Mono: connectors set Content-Length for a single buffer.
          return super.writeWith(single
              .doOnNext(keep)
              .doOnSuccess(ignored -> LlmHttp.requestBody(llm, copy.toByteArray())));
        }
        return super.writeWith(Flux.from(body)
            .doOnNext(keep)
            .doOnComplete(() -> LlmHttp.requestBody(llm, copy.toByteArray())));
      }
    }, context);
  }

  /** The response, its body fed to the call as the app consumes it. */
  private static ClientResponse observe(ClientResponse response, LlmCall llm) {
    try {
      llm.onResponse(response.statusCode().value(), response.headers().asHttpHeaders()::getFirst);
      return response.mutate()
          .body(body -> body
              .doOnNext(buffer -> {
                int n = buffer.readableByteCount();
                if (n > 0) {
                  byte[] bytes = new byte[n];
                  buffer.toByteBuffer(buffer.readPosition(), ByteBuffer.wrap(bytes), 0, n);
                  llm.feed(bytes, 0, n);
                }
              })
              .doOnComplete(llm::complete)
              .doOnError(llm::fail)
              .doOnCancel(llm::abort))
          .build();
    } catch (RuntimeException ex) {
      llm.complete();
      return response;
    }
  }
}
