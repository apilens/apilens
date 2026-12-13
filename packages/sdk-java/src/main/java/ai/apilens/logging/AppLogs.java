package ai.apilens.logging;

import ai.apilens.ApiLensClient;
import ai.apilens.LogRecord;
import ai.apilens.TraceContext;
import ai.apilens.internal.Strings;
import java.time.Instant;
import java.util.LinkedHashMap;
import java.util.Locale;
import java.util.Map;

/**
 * Turns one logging event into an API Lens log, shared by the Logback and Log4j2 appenders (the
 * port of the Python SDK's logging handler).
 *
 * <ul>
 *   <li>An event with a throwable becomes an {@code apilens.exception} log with the full exception
 *       ({@link LoggedExceptions}).
 *   <li>Any other event becomes a plain log of its level. A message logged with arguments ({@code
 *       log.info("order {} paid", 42)}) keeps its pattern as {@code message_template} and the
 *       arguments as {@code message.parameter.<n>} attributes; SLF4J key-value pairs and Log4j2
 *       map messages become attributes. Numbers stay numbers. The source file, line and method are
 *       sent as the code location when the logging system has them.
 *   <li>Inside a request the log carries the request's trace and {@code request_span_id}, the span
 *       id of the request row, so the dashboard shows the request and its payload next to the log.
 * </ul>
 *
 * Events below the {@link CaptureLogs} level, from the SDK's own {@code ai.apilens.*} loggers, or
 * logged while one is being shipped on the same thread, are ignored.
 */
public final class AppLogs {
  static final int SEVERITY_TRACE = 1;
  static final int SEVERITY_DEBUG = 5;
  static final int SEVERITY_INFO = 9;
  static final int SEVERITY_WARN = 13;
  static final int SEVERITY_ERROR = 17;
  static final int SEVERITY_FATAL = 21;

  /** Bounds on what one event adds: arguments and fields. */
  public static final int MAX_ATTRIBUTES = 32;

  private static final int MAX_MESSAGE_CHARS = 4000;

  private AppLogs() {}

  /** What a logging system knows about one event. */
  public record Event(
      Instant timestamp,
      String level,
      String loggerName,
      String formattedMessage,
      String template,
      Object[] arguments,
      Map<String, ?> fields,
      String threadName,
      Throwable throwable,
      StackTraceElement caller,
      String origin) {}

  /** The OTel severity number of a level name ({@code WARN} → 13); unknown names are INFO. */
  public static int severity(String level) {
    switch (Strings.clean(level).toUpperCase(Locale.ROOT)) {
      case "TRACE":
        return SEVERITY_TRACE;
      case "DEBUG":
        return SEVERITY_DEBUG;
      case "WARN":
      case "WARNING":
        return SEVERITY_WARN;
      case "ERROR":
        return SEVERITY_ERROR;
      case "FATAL":
      case "CRITICAL":
        return SEVERITY_FATAL;
      default:
        return SEVERITY_INFO;
    }
  }

  /** The level name the logs ingest stores: {@code WARN} → {@code WARNING}, {@code FATAL} → {@code CRITICAL}. */
  static String wireLevel(String level) {
    switch (severity(level)) {
      case SEVERITY_TRACE:
        return "TRACE";
      case SEVERITY_DEBUG:
        return "DEBUG";
      case SEVERITY_WARN:
        return "WARNING";
      case SEVERITY_ERROR:
        return "ERROR";
      case SEVERITY_FATAL:
        return "CRITICAL";
      default:
        return "INFO";
    }
  }

  /** Whether an event of {@code level} from {@code loggerName} would be shipped in {@code mode}. */
  public static boolean wanted(CaptureLogs mode, String level, String loggerName) {
    return mode != null && mode.ships(severity(level)) && !LoggedExceptions.ignored(loggerName);
  }

  /**
   * Builds and enqueues the log for {@code event} when {@code mode} ships its level. Never throws:
   * a logging call must not fail because of API Lens.
   */
  public static void capture(ApiLensClient client, CaptureLogs mode, Event event) {
    if (client == null || event == null || !wanted(mode, event.level(), event.loggerName())) {
      return;
    }
    LoggedExceptions.SENDING.set(Boolean.TRUE);
    try {
      client.captureLog(record(client, event));
    } catch (RuntimeException ignored) {
      // Best effort: the application's own log line has already been written.
    } finally {
      LoggedExceptions.SENDING.remove();
    }
  }

  /** The log for {@code event}. */
  public static LogRecord record(ApiLensClient client, Event event) {
    Map<String, Object> attributes = attributes(event);
    LogRecord.Builder builder;
    if (event.throwable() != null) {
      builder = LoggedExceptions.builder(
              client,
              event.timestamp(),
              event.loggerName(),
              event.formattedMessage(),
              event.threadName(),
              event.throwable(),
              attributes)
          .level(wireLevel(event.level()));
    } else {
      TraceContext trace = TraceContext.current();
      builder = LogRecord.builder()
          .timestamp(event.timestamp() == null ? Instant.now() : event.timestamp())
          .level(wireLevel(event.level()))
          .message(Strings.truncate(event.formattedMessage(), MAX_MESSAGE_CHARS))
          .loggerName(Strings.firstNonBlank(event.loggerName(), "root"))
          .traceId(trace.traceId())
          .spanId(trace.spanId())
          .requestSpanId(trace.spanId())
          .projectSlug(client.config().projectSlug())
          .appId(client.config().appId());
      if (!Strings.isBlank(event.threadName())) {
        attributes.put("thread.name", event.threadName());
      }
      builder.attributes(attributes);
    }
    if (hasArguments(event.arguments()) && !Strings.isBlank(event.template())) {
      builder.messageTemplate(event.template());
    }
    StackTraceElement caller = event.caller();
    if (caller != null) {
      builder.code(
          Strings.firstNonBlank(caller.getFileName(), caller.getClassName()),
          caller.getLineNumber(),
          caller.getClassName() + "." + caller.getMethodName());
    }
    return builder.origin(event.origin()).build();
  }

  private static Map<String, Object> attributes(Event event) {
    Map<String, Object> out = new LinkedHashMap<>();
    Object[] arguments = event.arguments();
    if (arguments != null && !Strings.isBlank(event.template())) {
      for (int i = 0; i < arguments.length && out.size() < MAX_ATTRIBUTES; i++) {
        if (!(arguments[i] instanceof Throwable)) {
          out.put("message.parameter." + i, arguments[i]);
        }
      }
    }
    if (event.fields() != null) {
      int added = 0;
      for (Map.Entry<String, ?> field : event.fields().entrySet()) {
        if (added >= MAX_ATTRIBUTES) {
          break;
        }
        if (!Strings.isBlank(field.getKey())) {
          out.put(field.getKey(), field.getValue());
          added++;
        }
      }
    }
    return out;
  }

  private static boolean hasArguments(Object[] arguments) {
    if (arguments == null) {
      return false;
    }
    for (Object argument : arguments) {
      if (!(argument instanceof Throwable)) {
        return true;
      }
    }
    return false;
  }
}
