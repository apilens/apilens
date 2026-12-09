package ai.apilens.logging;

import ai.apilens.ApiLensClient;
import ch.qos.logback.classic.Logger;
import ch.qos.logback.classic.LoggerContext;
import ch.qos.logback.classic.spi.ILoggingEvent;
import ch.qos.logback.classic.spi.IThrowableProxy;
import ch.qos.logback.classic.spi.ThrowableProxy;
import ch.qos.logback.core.AppenderBase;
import java.time.Instant;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.slf4j.ILoggerFactory;
import org.slf4j.LoggerFactory;
import org.slf4j.event.KeyValuePair;

/**
 * Logback appender that ships application logs at the {@link CaptureLogs} level (ERROR by
 * default), tied to the current request's trace (see {@link AppLogs}). An event with a throwable
 * becomes an {@code apilens.exception} log with the full exception.
 *
 * <p>Spring Boot attaches it to the root logger automatically ({@code apilens.capture-logs}); in
 * other apps call {@link #attach(ApiLensClient, CaptureLogs)}. An event must still pass its
 * logger's level: the appender never changes the logging configuration.
 */
public class ApiLensLogbackAppender extends AppenderBase<ILoggingEvent> {
  public static final String NAME = "APILENS";

  /** {@link AppLogs.Event#origin()} of the logs this appender ships. */
  public static final String ORIGIN = "auto.log.logback";

  private final ApiLensClient client;
  private final CaptureLogs mode;
  private Logger attachedTo;

  /** An appender that ships ERROR and above ({@link CaptureLogs#ERRORS}). */
  public ApiLensLogbackAppender(ApiLensClient client) {
    this(client, CaptureLogs.ERRORS);
  }

  public ApiLensLogbackAppender(ApiLensClient client, CaptureLogs mode) {
    this.client = client;
    this.mode = mode == null ? CaptureLogs.ERRORS : mode;
    setName(NAME);
  }

  /** The lowest level this appender ships. */
  public CaptureLogs mode() {
    return mode;
  }

  /**
   * Starts an appender on the root logger of the active Logback context. When SLF4J is not bound
   * to Logback the appender is returned unattached and {@link #detach()} does nothing.
   */
  public static ApiLensLogbackAppender attach(ApiLensClient client) {
    return attach(client, CaptureLogs.ERRORS);
  }

  /** {@link #attach(ApiLensClient)} shipping events at {@code mode}'s level and above. */
  public static ApiLensLogbackAppender attach(ApiLensClient client, CaptureLogs mode) {
    ApiLensLogbackAppender appender = new ApiLensLogbackAppender(client, mode);
    ILoggerFactory factory = LoggerFactory.getILoggerFactory();
    if (factory instanceof LoggerContext context) {
      appender.attachTo(context.getLogger(org.slf4j.Logger.ROOT_LOGGER_NAME));
    }
    return appender;
  }

  /** Starts this appender and adds it to {@code logger}. */
  public void attachTo(Logger logger) {
    setContext(logger.getLoggerContext());
    start();
    logger.addAppender(this);
    attachedTo = logger;
  }

  /** Removes this appender from the logger it was attached to and stops it. */
  public void detach() {
    if (attachedTo != null) {
      attachedTo.detachAppender(this);
      attachedTo = null;
    }
    stop();
  }

  @Override
  protected void append(ILoggingEvent event) {
    if (event == null || !AppLogs.wanted(mode, event.getLevel().toString(), event.getLoggerName())) {
      return;
    }
    IThrowableProxy proxy = event.getThrowableProxy();
    Throwable throwable = proxy instanceof ThrowableProxy throwableProxy ? throwableProxy.getThrowable() : null;
    StackTraceElement[] callerData = event.getCallerData();
    AppLogs.capture(client, mode, new AppLogs.Event(
        Instant.ofEpochMilli(event.getTimeStamp()),
        event.getLevel().toString(),
        event.getLoggerName(),
        event.getFormattedMessage(),
        event.getMessage(),
        event.getArgumentArray(),
        keyValues(event.getKeyValuePairs()),
        event.getThreadName(),
        throwable,
        callerData == null || callerData.length == 0 ? null : callerData[0],
        ORIGIN));
  }

  /** SLF4J 2 key-value pairs ({@code log.atInfo().addKeyValue("orderId", 42)}) as attributes. */
  private static Map<String, Object> keyValues(List<KeyValuePair> pairs) {
    if (pairs == null || pairs.isEmpty()) {
      return Map.of();
    }
    Map<String, Object> out = new LinkedHashMap<>();
    for (KeyValuePair pair : pairs) {
      if (pair != null && pair.key != null) {
        out.put(pair.key, pair.value);
      }
    }
    return out;
  }
}
