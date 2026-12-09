package ai.apilens.logging;

import java.util.Locale;
import java.util.Set;

/**
 * The lowest level of application logs the appenders ship ({@code apilens.capture-logs}, env
 * {@code APILENS_CAPTURE_LOGS}): {@code errors} (the default), {@code warning}, {@code info},
 * {@code debug}, or {@code off}. The same modes as the Python and JS SDKs.
 */
public enum CaptureLogs {
  OFF(Integer.MAX_VALUE),
  ERRORS(AppLogs.SEVERITY_ERROR),
  WARNING(AppLogs.SEVERITY_WARN),
  INFO(AppLogs.SEVERITY_INFO),
  DEBUG(AppLogs.SEVERITY_DEBUG);

  /** The environment variable that sets the mode when the configuration does not. */
  public static final String ENV = "APILENS_CAPTURE_LOGS";

  private static final Set<String> TRUE = Set.of("1", "true", "yes", "on");
  private static final Set<String> FALSE = Set.of("0", "false", "no", "none", "disabled");

  private final int threshold;

  CaptureLogs(int threshold) {
    this.threshold = threshold;
  }

  /** Whether a log of OTel severity number {@code severity} is shipped in this mode. */
  public boolean ships(int severity) {
    return severity >= threshold;
  }

  /** The mode's name as configured: {@code errors}, {@code warning}, ... */
  public String value() {
    return name().toLowerCase(Locale.ROOT);
  }

  /**
   * The mode {@code value} names; blank means {@link #ERRORS}. {@code error} and {@code warn} are
   * accepted, booleans map to {@code errors} / {@code off}.
   *
   * @throws IllegalArgumentException naming {@code name} for anything else
   */
  public static CaptureLogs parse(String value, String name) {
    if (value == null || value.isBlank()) {
      return ERRORS;
    }
    String raw = value.trim().toLowerCase(Locale.ROOT);
    switch (raw) {
      case "off":
        return OFF;
      case "errors":
      case "error":
        return ERRORS;
      case "warning":
      case "warn":
        return WARNING;
      case "info":
        return INFO;
      case "debug":
        return DEBUG;
      default:
        break;
    }
    if (TRUE.contains(raw)) {
      return ERRORS;
    }
    if (FALSE.contains(raw)) {
      return OFF;
    }
    throw new IllegalArgumentException(
        name + ": expected one of off, errors, warning, info, debug, got \"" + value + "\"");
  }

  /**
   * The configured mode: {@code configured} when set, else {@code APILENS_CAPTURE_LOGS}, else
   * {@link #ERRORS}.
   */
  public static CaptureLogs resolve(String configured, String env) {
    if (configured != null && !configured.isBlank()) {
      return parse(configured, "apilens.capture-logs");
    }
    return parse(env, ENV);
  }
}
