package ai.apilens.logging;

import ai.apilens.ApiLensClient;
import java.beans.PropertyChangeListener;
import java.time.Instant;
import java.util.concurrent.TimeUnit;
import org.apache.logging.log4j.Level;
import org.apache.logging.log4j.LogManager;
import org.apache.logging.log4j.core.LogEvent;
import org.apache.logging.log4j.core.LoggerContext;
import org.apache.logging.log4j.core.appender.AbstractAppender;
import org.apache.logging.log4j.core.config.Configuration;
import org.apache.logging.log4j.core.config.Property;
import org.apache.logging.log4j.message.MapMessage;
import org.apache.logging.log4j.message.Message;

/**
 * Log4j2 appender that ships application logs at the {@link CaptureLogs} level (ERROR by
 * default), tied to the current request's trace (see {@link AppLogs}). An event with a throwable
 * becomes an {@code apilens.exception} log with the full exception; a {@code MapMessage}'s
 * entries become attributes.
 *
 * <p>Spring Boot attaches it to the root logger automatically when Log4j2 is the logging system
 * ({@code apilens.capture-logs}); in other apps call {@link #attach(ApiLensClient, CaptureLogs)}.
 * It is re-attached when Log4j2 reloads its configuration.
 */
public class ApiLensLog4j2Appender extends AbstractAppender {
  public static final String NAME = "APILENS";

  /** {@link AppLogs.Event#origin()} of the logs this appender ships. */
  public static final String ORIGIN = "auto.log.log4j2";

  private final ApiLensClient client;
  private final CaptureLogs mode;
  private LoggerContext attachedTo;
  private PropertyChangeListener reattach;
  private volatile boolean detaching;

  /** An appender that ships ERROR and above ({@link CaptureLogs#ERRORS}). */
  public ApiLensLog4j2Appender(ApiLensClient client) {
    this(client, CaptureLogs.ERRORS);
  }

  public ApiLensLog4j2Appender(ApiLensClient client, CaptureLogs mode) {
    super(NAME, null, null, true, Property.EMPTY_ARRAY);
    this.client = client;
    this.mode = mode == null ? CaptureLogs.ERRORS : mode;
  }

  /** The lowest level this appender ships. */
  public CaptureLogs mode() {
    return mode;
  }

  /**
   * Starts an appender on the root logger of the active Log4j2 context. When the Log4j2 API is not
   * backed by log4j-core the appender is returned unattached and {@link #detach()} does nothing.
   */
  public static ApiLensLog4j2Appender attach(ApiLensClient client) {
    return attach(client, CaptureLogs.ERRORS);
  }

  /** {@link #attach(ApiLensClient)} shipping events at {@code mode}'s level and above. */
  public static ApiLensLog4j2Appender attach(ApiLensClient client, CaptureLogs mode) {
    ApiLensLog4j2Appender appender = new ApiLensLog4j2Appender(client, mode);
    if (LogManager.getContext(false) instanceof LoggerContext context) {
      appender.attachTo(context);
    }
    return appender;
  }

  /** Starts this appender and adds it to the root logger of {@code context}. */
  public void attachTo(LoggerContext context) {
    start();
    addTo(context.getConfiguration());
    context.updateLoggers();
    reattach = event -> {
      if (LoggerContext.PROPERTY_CONFIG.equals(event.getPropertyName())
          && event.getNewValue() instanceof Configuration configuration) {
        // Fired after the loggers already point at the new configuration's LoggerConfigs, which
        // pick the appender up in place; calling updateLoggers here would fire this again.
        addTo(configuration);
      }
    };
    context.addPropertyChangeListener(reattach);
    attachedTo = context;
  }

  /** Removes this appender from the context it was attached to and stops it. */
  public void detach() {
    if (attachedTo != null) {
      attachedTo.removePropertyChangeListener(reattach);
      attachedTo.getConfiguration().getRootLogger().removeAppender(NAME);
      attachedTo.updateLoggers();
      attachedTo = null;
    }
    detaching = true;
    stop();
  }

  /**
   * Ignored until {@link #detach()}: Log4j2 stops the previous configuration's appenders when it
   * reloads, and this instance moves to the new configuration rather than being replaced.
   */
  @Override
  public boolean stop(long timeout, TimeUnit timeUnit) {
    if (!detaching) {
      return true;
    }
    return super.stop(timeout, timeUnit);
  }

  private void addTo(Configuration configuration) {
    if (configuration.getRootLogger().getAppenders().containsKey(NAME)) {
      return;
    }
    configuration.addAppender(this);
    configuration.getRootLogger().addAppender(this, threshold(mode), null);
  }

  /** The appender-ref level of {@code mode} (Log4j2 filters below it before calling append). */
  static Level threshold(CaptureLogs mode) {
    switch (mode) {
      case DEBUG:
        return Level.DEBUG;
      case INFO:
        return Level.INFO;
      case WARNING:
        return Level.WARN;
      case OFF:
        return Level.OFF;
      default:
        return Level.ERROR;
    }
  }

  @Override
  public void append(LogEvent event) {
    if (event == null || !AppLogs.wanted(mode, event.getLevel().name(), event.getLoggerName())) {
      return;
    }
    Message message = event.getMessage();
    AppLogs.capture(client, mode, new AppLogs.Event(
        Instant.ofEpochMilli(event.getTimeMillis()),
        event.getLevel().name(),
        event.getLoggerName(),
        message == null ? "" : message.getFormattedMessage(),
        message == null ? "" : message.getFormat(),
        message == null ? null : message.getParameters(),
        message instanceof MapMessage<?, ?> map ? map.getData() : null,
        event.getThreadName(),
        event.getThrown(),
        event.getSource(),
        ORIGIN));
  }
}
