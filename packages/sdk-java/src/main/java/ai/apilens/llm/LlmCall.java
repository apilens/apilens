package ai.apilens.llm;

import ai.apilens.llm.LlmProviders.RequestInfo;
import ai.apilens.llm.LlmProviders.Target;
import ai.apilens.llm.LlmProviders.Usage;
import com.fasterxml.jackson.databind.JsonNode;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.function.Function;
import java.util.logging.Level;
import java.util.logging.Logger;

/**
 * One LLM call from request to finished record.
 *
 * <p>Created when an outbound request is recognised as an LLM call (see {@link LlmHttp}), fed the
 * response (a whole body, or stream chunks as the app reads them) and finished exactly once: at
 * the end of the body, when the app closes or abandons a stream, or when the request fails. Every
 * method swallows its own errors: a parser bug must cost a record, never the app's call (spec
 * A19). The bytes the app reads are never changed: chunks are copied, not consumed.
 */
public final class LlmCall {
  private static final Logger LOGGER = Logger.getLogger("apilens");

  /** Largest body read for usage; a bigger one is recorded without it. */
  static final int MAX_BODY_BYTES = 8 * 1024 * 1024;
  /**
   * Characters per token when a stream reports no usage (a rough, documented estimate; such
   * records are flagged {@code usage_estimated}).
   */
  static final int CHARS_PER_TOKEN = 4;

  private enum Mode { JSON, SSE, NDJSON, EVENTSTREAM }

  final Target target;
  RequestInfo request;
  final String traceId;
  final String spanId;
  final int attempt;
  final LlmContext.Origin origin;
  private final long startedNanos = System.nanoTime();
  private final Instant startedAt = Instant.now();
  private int statusCode;
  private Usage usage = new Usage();
  private Double ttftMs;
  private boolean streaming;
  private Mode mode = Mode.JSON;
  private Double costHeader;
  private Bytes body = new Bytes();
  private boolean tooBig;
  // The partial line (or event-stream message) so far.
  private ByteArrayOutputStream line = new ByteArrayOutputStream();
  // Event-stream bytes not yet framed: a growable buffer, compacted once per chunk.
  private byte[] frames = new byte[0];
  private int framesLength;
  private String sseEvent = "";
  private final List<String> sseData = new ArrayList<>();
  // The stream said it was done ([DONE], a stop event): a close after that is the client
  // finishing up, not an abort.
  private boolean sawEnd;
  private boolean done;
  // Opt-in content capture (P8.2): the request's messages (normalised as soon as the body is
  // known, so its bytes and base64 media are not kept) and the reply of a stream, accumulated
  // event by event. Off for this call when content capture is off, the API carries no chat, or
  // its request was sampled out when it began (A4). A failure only costs the content
  // (contentFailed), never the record.
  private final boolean captureContent;
  private List<LlmContent.Message> contentMessages;
  // True when the request body said it is not a chat (an Ollama /api/generate prompt).
  private boolean contentNotChat;
  private LlmContent.Stream contentStream;
  private boolean contentFailed;

  LlmCall(Target target, RequestInfo request, String traceId, String spanId, int attempt, LlmContext.Origin origin) {
    this.target = target;
    this.request = request;
    this.traceId = traceId == null ? "" : traceId;
    this.spanId = spanId == null ? "" : spanId;
    this.attempt = Math.max(attempt, 1);
    this.streaming = request.stream;
    // What made the call, captured now: the call may finish on another thread or after its
    // request (a stream read later).
    this.origin = origin;
    this.captureContent = LlmContent.supports(target.api) && LlmContent.enabled()
        && LlmContext.contentAllowed(origin);
    if (captureContent) {
      contentStream = new LlmContent.Stream();
    }
  }

  /** Raw request bytes this call holds for content: none, they are normalised when received. */
  synchronized int contentRequestBytesHeld() {
    return 0;
  }

  /** True when this call captures its prompt and reply (content capture on, a chat-like API). */
  boolean capturesContent() {
    return captureContent;
  }

  /**
   * The request body for content capture only (it does not change the model, stream flag or
   * input estimate): normalised into messages at once, the bytes are not kept (A4). The AWS
   * SDK's body is read only when content capture is on.
   */
  synchronized void contentRequest(byte[] bytes) {
    if (!captureContent || done || contentFailed || bytes == null || bytes.length == 0 || bytes.length > MAX_BODY_BYTES) {
      return;
    }
    try {
      JsonNode json;
      try {
        json = LlmProviders.JSON.readTree(bytes);
      } catch (IOException ex) {
        json = null; // not JSON: no messages
      }
      List<LlmContent.Message> messages = LlmContent.messages(target.api, json);
      contentNotChat = messages == null;
      contentMessages = messages;
    } catch (RuntimeException | StackOverflowError ex) {
      contentFailed = true;
      contentMessages = null;
      contentStream = null;
    }
  }

  /** Feeds a stream event to the content accumulator; a failure there only costs the content. */
  private void contentEvent(String name, JsonNode data) {
    if (contentStream == null || contentFailed) {
      return;
    }
    try {
      contentStream.event(target.api, name, data);
    } catch (RuntimeException | StackOverflowError ex) {
      contentFailed = true;
      contentStream = null;
    }
  }

  /**
   * The request body, when it is only known after the call started (WebClient writes it later).
   * Before the response arrives, so the model and the stream flag are known when it finishes.
   */
  synchronized void requestBody(byte[] bytes) {
    try {
      if (!done && bytes != null && bytes.length > 0) {
        contentRequest(bytes);
        request = LlmProviders.parseRequest(target, bytes);
        streaming = streaming || request.stream;
      }
    } catch (RuntimeException ex) {
      // Only the exception's type: its message could quote the request.
      LOGGER.log(Level.FINE, "apilens: LLM request parse failed ({0})", ex.getClass().getName());
    }
  }

  /**
   * The request body's size when its bytes are not read (the AWS SDK's): it stands in for the
   * prompt's when a stream reports no usage.
   */
  synchronized void requestSize(long bytes) {
    if (!done && bytes > 0 && request.promptChars == 0) {
      request.promptChars = bytes;
    }
  }

  // ---- response headers ----------------------------------------------------

  /** The status and headers arrived; {@code header} looks a header up by lower-case name. */
  public synchronized void onResponse(int status, Function<String, String> header) {
    try {
      statusCode = Math.max(status, 0);
      String ctype = lower(header.apply("content-type"));
      if (ctype.contains("text/event-stream")) {
        mode = Mode.SSE;
        streaming = true;
      } else if (ctype.contains("application/x-ndjson") || ctype.contains("application/jsonl")) {
        mode = Mode.NDJSON;
        streaming = true;
      } else if (ctype.contains("application/vnd.amazon.eventstream")) {
        mode = Mode.EVENTSTREAM;
        streaming = true;
      }
      String cost = header.apply("x-litellm-response-cost");
      if (cost != null && !cost.isBlank()) {
        double value = Double.parseDouble(cost.trim());
        if (value >= 0 && Double.isFinite(value)) {
          costHeader = value;
        }
      }
      if ("bedrock".equals(target.provider)) {
        // InvokeModel reports token counts in headers, whatever the model family.
        String in = header.apply("x-amzn-bedrock-input-token-count");
        if (in != null && !in.isBlank()) {
          usage.hasUsage = true;
          usage.input = Math.max(Long.parseLong(in.trim()), 0);
          String out = header.apply("x-amzn-bedrock-output-token-count");
          usage.output = out == null || out.isBlank() ? 0 : Math.max(Long.parseLong(out.trim()), 0);
        }
        String requestId = header.apply("x-amzn-requestid");
        if (requestId != null) {
          usage.responseId = requestId.trim();
        }
        String error = header.apply("x-amzn-errortype");
        if (error != null && !error.isBlank() && status >= 400) {
          usage.errorType = LlmProviders.errorCode(error, "");
        }
      }
    } catch (RuntimeException ex) {
      // a header the call cannot read is not worth the record
    }
  }

  private static String lower(String value) {
    return value == null ? "" : value.toLowerCase(Locale.ROOT);
  }

  // ---- body ------------------------------------------------------------------

  /** A chunk of the response body, as the app reads it. The bytes are copied, never changed. */
  public void feed(byte[] chunk, int offset, int length) {
    if (chunk == null || length <= 0) {
      return;
    }
    synchronized (this) {
      if (done) {
        return;
      }
      try {
        if (ttftMs == null && mode == Mode.JSON && streaming) {
          markOutput();
        }
        if (mode == Mode.JSON || statusCode >= 400) {
          if (tooBig || body.size() + length > MAX_BODY_BYTES) {
            tooBig = true;
            body = new Bytes();
            return;
          }
          body.write(chunk, offset, length);
          return;
        }
        if (mode == Mode.EVENTSTREAM) {
          feedEventStream(chunk, offset, length);
        } else {
          feedLines(chunk, offset, length);
        }
      } catch (RuntimeException ex) {
        // Only the exception's type: its message could quote the response.
        LOGGER.log(Level.FINE, "apilens: LLM response parse failed ({0})", ex.getClass().getName());
      }
    }
  }

  /** {@link #feed(byte[], int, int)} for a buffer; its position and limit are left as they were. */
  public void feed(ByteBuffer buffer) {
    if (buffer == null || !buffer.hasRemaining()) {
      return;
    }
    ByteBuffer copy = buffer.duplicate();
    byte[] bytes = new byte[copy.remaining()];
    copy.get(bytes);
    feed(bytes, 0, bytes.length);
  }

  private void feedLines(byte[] chunk, int offset, int length) {
    int end = offset + length;
    int start = offset;
    for (int i = offset; i < end; i++) {
      if (chunk[i] != '\n') {
        continue;
      }
      byte[] raw;
      if (line.size() > 0) {
        line.write(chunk, start, i - start);
        raw = line.toByteArray();
        line = new ByteArrayOutputStream();
      } else {
        raw = java.util.Arrays.copyOfRange(chunk, start, i);
      }
      start = i + 1;
      String text = new String(raw, StandardCharsets.UTF_8);
      if (text.endsWith("\r")) {
        text = text.substring(0, text.length() - 1);
      }
      lineDone(text);
    }
    if (start < end && line.size() + (end - start) <= MAX_BODY_BYTES) {
      line.write(chunk, start, end - start);
    }
  }

  private void lineDone(String text) {
    if (mode == Mode.NDJSON) {
      if (!text.isBlank()) {
        event("", text);
      }
      return;
    }
    if (text.isEmpty()) {
      if (!sseData.isEmpty()) {
        event(sseEvent, String.join("\n", sseData));
      }
      sseEvent = "";
      sseData.clear();
    } else if (text.startsWith("data:")) {
      sseData.add(stripLeadingSpaces(text.substring(5)));
    } else if (text.startsWith("event:")) {
      sseEvent = text.substring(6).trim();
    }
  }

  private static String stripLeadingSpaces(String value) {
    int i = 0;
    while (i < value.length() && value.charAt(i) == ' ') {
      i++;
    }
    return value.substring(i);
  }

  private void event(String name, String text) {
    if (text.strip().equals("[DONE]")) {
      sawEnd = true;
      return;
    }
    JsonNode data;
    try {
      data = LlmProviders.JSON.readTree(text);
    } catch (IOException ex) {
      return;
    }
    if (LlmProviders.feedEvent(usage, target.api, name, data)) {
      markOutput();
    }
    contentEvent(name, data);
    if ("message_stop".equals(name) || "response.completed".equals(name)) {
      sawEnd = true;
    }
  }

  /**
   * AWS event-stream framing (Bedrock's ConverseStream and InvokeModelWithResponseStream): each
   * message is a 12-byte prelude (total length, headers length, CRC), headers, a JSON payload and
   * a CRC. CRCs are not checked: the client already did, and a bad frame only costs the record.
   */
  private void feedEventStream(byte[] chunk, int offset, int length) {
    if (framesLength + length > MAX_BODY_BYTES) {
      return;
    }
    if (framesLength + length > frames.length) {
      frames = java.util.Arrays.copyOf(frames, Math.max(framesLength + length, frames.length * 2));
    }
    System.arraycopy(chunk, offset, frames, framesLength, length);
    framesLength += length;
    byte[] buf = frames;
    int end = framesLength;
    int pos = 0;
    while (end - pos >= 12) {
      int total = readInt(buf, pos);
      int headersLength = readInt(buf, pos + 4);
      if (total < 16 || headersLength < 0 || headersLength > total - 16) {
        // Not event-stream framing after all: stop reading rather than misparse.
        mode = Mode.JSON;
        frames = new byte[0];
        framesLength = 0;
        return;
      }
      if (end - pos < total) {
        break;
      }
      String eventType = "";
      String messageType = "";
      String exceptionType = "";
      int h = pos + 12;
      int headersEnd = h + headersLength;
      while (h < headersEnd) {
        int nameLength = buf[h] & 0xff;
        String name = new String(buf, h + 1, nameLength, StandardCharsets.UTF_8);
        h += 1 + nameLength;
        int type = buf[h] & 0xff;
        h += 1;
        String value = "";
        switch (type) {
          case 0, 1 -> { }
          case 2 -> h += 1;
          case 3 -> h += 2;
          case 4 -> h += 4;
          case 5, 8 -> h += 8;
          case 9 -> h += 16;
          case 6, 7 -> {
            int valueLength = ((buf[h] & 0xff) << 8) | (buf[h + 1] & 0xff);
            if (type == 7) {
              value = new String(buf, h + 2, valueLength, StandardCharsets.UTF_8);
            }
            h += 2 + valueLength;
          }
          default -> h = headersEnd;
        }
        switch (name) {
          case ":event-type" -> eventType = value;
          case ":message-type" -> messageType = value;
          case ":exception-type" -> exceptionType = value;
          default -> { }
        }
      }
      int payloadStart = pos + 12 + headersLength;
      int payloadLength = total - 12 - headersLength - 4;
      if ("exception".equals(messageType) || "error".equals(messageType)) {
        usage.errorType = LlmProviders.errorCode(exceptionType, "stream_error");
      } else if (payloadLength > 0) {
        try {
          JsonNode data = LlmProviders.JSON.readTree(buf, payloadStart, payloadLength);
          if (LlmProviders.feedEvent(usage, target.api, eventType, data)) {
            markOutput();
          }
          contentEvent(eventType, data);
        } catch (IOException ex) {
          // a payload that is not JSON carries nothing to count
        }
        if ("messageStop".equals(eventType) || "metadata".equals(eventType)) {
          sawEnd = true;
        }
      }
      pos += total;
    }
    // Only the partial frame (if any) is kept: each byte is copied a bounded number of times.
    System.arraycopy(frames, pos, frames, 0, end - pos);
    framesLength = end - pos;
  }

  /** A byte buffer that lends its array instead of copying it. */
  private static final class Bytes extends ByteArrayOutputStream {
    byte[] array() {
      return buf;
    }
  }

  private static int readInt(byte[] buf, int at) {
    return ((buf[at] & 0xff) << 24) | ((buf[at + 1] & 0xff) << 16) | ((buf[at + 2] & 0xff) << 8)
        | (buf[at + 3] & 0xff);
  }

  private void markOutput() {
    if (ttftMs == null) {
      ttftMs = (System.nanoTime() - startedNanos) / 1_000_000.0;
    }
  }

  // ---- finishing ---------------------------------------------------------------

  /** The body was read to its end. */
  public void complete() {
    finish(null, "");
  }

  /** The app stopped reading (closed or cancelled the stream) before its end. */
  public void abort() {
    finish(null, "aborted");
  }

  /** The app dropped the response without reading it. */
  void notConsumed() {
    finish(null, "not_consumed");
  }

  /** The request or the read failed. */
  public void fail(Throwable error) {
    finish(error, "");
  }

  /** Builds the record and routes it; only the first call has an effect. */
  void finish(Throwable error, String reason) {
    LlmCallRecord record;
    synchronized (this) {
      if (done) {
        return;
      }
      try {
        record = record(error, reason);
      } catch (RuntimeException ex) {
        LOGGER.log(Level.FINE, "apilens: LLM call record failed ({0})", ex.getClass().getName());
        record = null;
      }
      done = true;
      body = null;
      line = null;
    }
    if (record != null) {
      try {
        LlmContext.dispatch(record, origin);
      } catch (RuntimeException ex) {
        LOGGER.log(Level.FINE, "apilens: LLM call dispatch failed ({0})", ex.getClass().getName());
      }
    }
  }

  /** True once the call finished (its record was built). */
  public synchronized boolean isDone() {
    return done;
  }

  /** True when the request asked for a stream (by its body or its URL) or the response is one. */
  public synchronized boolean streaming() {
    return streaming;
  }

  private LlmCallRecord record(Throwable error, String reason) {
    if (mode != Mode.JSON && mode != Mode.EVENTSTREAM && (line.size() > 0 || !sseData.isEmpty())) {
      // A last NDJSON line or SSE event without its trailing newline.
      byte[] tail = "\n\n".getBytes(StandardCharsets.UTF_8);
      feedLines(tail, 0, tail.length);
    }
    if ("aborted".equals(reason) && (sawEnd || (!usage.finishReason.isEmpty() && usage.hasUsage))) {
      reason = "";
    }
    Usage u = usage;
    Bytes raw = body == null ? new Bytes() : body;
    JsonNode replyBody = null;
    if (statusCode >= 400) {
      if (u.errorType.isEmpty()) {
        u.errorType = LlmProviders.errorType(statusCode, raw.toByteArray());
      }
    } else if (raw.size() > 0 && !tooBig && mode == Mode.JSON) {
      try {
        // Without copying the body, and without building the parts that carry no usage
        // (embedding vectors, base64 images).
        JsonNode data = LlmProviders.readLean(raw.array(), 0, raw.size());
        replyBody = data;
        Usage parsed = LlmProviders.parseBody(target.api, data);
        if ("bedrock".equals(target.provider)) {
          // Header usage (InvokeModel) and the request id stay unless the body reports its own.
          if (!parsed.hasUsage && u.hasUsage) {
            parsed.hasUsage = true;
            parsed.input = u.input;
            parsed.output = u.output;
          }
          if (parsed.responseId.isEmpty()) {
            parsed.responseId = u.responseId;
          }
        }
        u = usage = parsed;
        // The whole body arrived: a close that cut the app's read short (a JSON parser stops at
        // the closing brace) lost nothing.
        if ("aborted".equals(reason)) {
          reason = "";
        }
      } catch (IOException ex) {
        // truncated or not JSON: recorded without usage
      }
    }
    LlmCallRecord record = new LlmCallRecord();
    record.timestamp = startedAt;
    record.provider = target.provider;
    record.requestModel = request.model.isEmpty() ? defaultModel(u) : request.model;
    record.responseModel = u.responseModel;
    record.operation = target.operation;
    record.traceId = traceId;
    record.spanId = spanId;
    record.responseId = u.responseId;
    record.serviceTier = u.serviceTier.isEmpty() ? request.serviceTier : u.serviceTier;
    record.input = u.input;
    record.cacheRead = u.cacheRead;
    record.cacheWrite5m = u.cacheWrite5m;
    record.cacheWrite1h = u.cacheWrite1h;
    record.output = u.output;
    record.reasoning = u.reasoning;
    record.audioIn = u.audioIn;
    record.audioOut = u.audioOut;
    record.imageIn = u.imageIn;
    record.units = u.units;
    record.unitKind = u.unitKind;
    record.providerCostUsd = u.providerCostUsd != null ? u.providerCostUsd : costHeader;
    String finish = reason.isEmpty() ? u.finishReason : reason;
    record.finishReason = finish.length() > 128 ? finish.substring(0, 128) : finish;
    record.attempt = attempt;
    record.streaming = streaming;
    record.durationMs = (System.nanoTime() - startedNanos) / 1_000_000.0;
    record.ttftMs = streaming ? ttftMs : null;
    record.toolCalls = new ArrayList<>(u.toolCalls);
    if (error != null) {
      record.status = "error";
      String name = error.getClass().getSimpleName();
      // A class-name-like marker: the server reads it as a client-side failure (never a provider's code).
      record.errorType = LlmProviders.errorCode(name, "ClientError");
    } else if (statusCode >= 400 || !u.errorType.isEmpty()) {
      record.status = "error";
      record.errorType = LlmProviders.errorCode(u.errorType, "");
    }
    if (streaming && !u.hasUsage && statusCode < 400) {
      // The stream ended without a usage report (no include_usage, or it was cut off): estimate
      // from the text so cost is not silently 0.
      record.usageEstimated = true;
      record.output = Math.max(record.output, ceilDiv(u.outputChars, CHARS_PER_TOKEN));
      if (record.input == 0) {
        record.input = ceilDiv(request.promptChars, CHARS_PER_TOKEN);
      }
    }
    if (captureContent) {
      attachContent(record, replyBody);
    }
    return record;
  }

  /**
   * The call's prompt and reply (opt-in content capture). Any failure costs only the content: the
   * record goes out without it. Nothing is logged, not even the exception's type.
   */
  private void attachContent(LlmCallRecord record, JsonNode replyBody) {
    try {
      if (contentFailed) {
        return;
      }
      if (contentNotChat) {
        return; // not a chat call after all (an Ollama /api/generate prompt)
      }
      // No body seen (an AWS SDK async body): the reply alone.
      List<LlmContent.Message> messages = contentMessages == null ? new ArrayList<>() : contentMessages;
      LlmContent.Message reply = null;
      if (!"error".equals(record.status)) {
        reply = replyBody != null ? LlmContent.reply(target.api, replyBody)
            : contentStream == null ? null : contentStream.reply(target.api);
      }
      LlmContext.Recorder rec = LlmContext.recorder();
      LlmContent.Built built = LlmContent.build(messages, reply, rec == null ? null : rec.redactor());
      record.content = built.content();
      record.contentBytes = built.bytes();
      record.contentTextBytes = built.textBytes();
    } catch (RuntimeException | StackOverflowError ex) {
      record.dropContent();
    } finally {
      contentMessages = null;
      contentStream = null;
    }
  }

  private static long ceilDiv(long value, long by) {
    return (value + by - 1) / by;
  }

  /**
   * A model for a call that named none (ingest needs one): OpenAI's images API defaults to
   * dall-e-2; anything else, whose response named no model either, is recorded as unknown (and
   * stays unpriced).
   */
  private String defaultModel(Usage u) {
    if (!u.responseModel.isEmpty()) {
      return "";
    }
    if (LlmProviders.OPENAI_IMAGES.equals(target.api)) {
      return "dall-e-2";
    }
    return "unknown";
  }
}
