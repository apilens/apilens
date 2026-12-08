package ai.apilens;

import ai.apilens.internal.Wire;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.regex.Pattern;

/**
 * The dependency summary of one request (ADR 0012): every database statement and outbound HTTP
 * call it made, counted per dependency {@code (kind, system, target, operation)} before the
 * sampling decision. The groups ride on the request record as {@code deps}, and request records
 * are never sampled, so time per dependency is exact at any {@code sampleRate}. The spans of the
 * same calls follow sampling as before.
 *
 * <p>A request sends at most {@link #MAX_DEP_GROUPS} groups; the smallest are folded into one
 * {@code other} group per kind, which keeps calls and time per kind exact. LLM calls are not
 * dependencies (they have their own records). Names are normalised the way ingest normalises
 * them ({@code internal/ingest/deps.go}; the shared table is {@code deps_golden.json} in the
 * tests). Thread-safe: a request's calls may finish on worker threads.
 */
public final class DepSummary {
  /** Most groups one request sends. */
  public static final int MAX_DEP_GROUPS = 50;
  // Largest groups that survive a fold; the rest become one group per kind.
  private static final int FOLD_KEEP = MAX_DEP_GROUPS - 5;
  // Distinct groups tracked while a request runs; later ones go straight to their kind's
  // "other" group.
  static final int MAX_LIVE_GROUPS = 500;

  private static final Set<String> KINDS = Set.of("db", "http", "cache", "queue");
  private static final Map<String, String> SYSTEM_ALIASES = Map.ofEntries(
      Map.entry("postgres", "postgresql"),
      Map.entry("pg", "postgresql"),
      Map.entry("psycopg", "postgresql"),
      Map.entry("psycopg2", "postgresql"),
      Map.entry("asyncpg", "postgresql"),
      Map.entry("mysql2", "mysql"),
      Map.entry("pymysql", "mysql"),
      Map.entry("mongo", "mongodb"),
      Map.entry("sqlserver", "mssql"),
      Map.entry("microsoft.sql_server", "mssql"),
      Map.entry("oracle.db", "oracle"),
      Map.entry("aws.dynamodb", "dynamodb"),
      Map.entry("sqlite3", "sqlite"),
      Map.entry("https", "http"));
  private static final Set<String> HTTP_METHODS =
      Set.of("GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "TRACE", "CONNECT", "QUERY");
  private static final Pattern SYSTEM_BAD = Pattern.compile("[^a-z0-9._-]");
  private static final Pattern CONTROL = Pattern.compile("[\\x00-\\x1f\\x7f]");
  private static final Pattern OPERATION_END = Pattern.compile("[ \\t\\r\\n(]");
  private static final Pattern OPERATION_OK = Pattern.compile("[A-Z_]+");

  // (kind, system, target, operation) -> its counts, in first-seen order.
  private final Map<List<String>, Group> groups = new LinkedHashMap<>();

  private static final class Group {
    long calls;
    double totalMs;
    double maxMs;
    long errors;
  }

  /** {@code db}, {@code http}, {@code cache} or {@code queue}; anything else is {@code other}. */
  public static String kind(String value) {
    String kind = text(value).toLowerCase(Locale.ROOT);
    return KINDS.contains(kind) ? kind : "other";
  }

  /** The system of a dependency of (normalised) {@code kind}: aliases folded, {@code unknown} when empty. */
  public static String system(String kind, String value) {
    if ("http".equals(kind)) {
      return "http";
    }
    String system = text(value).toLowerCase(Locale.ROOT);
    String alias = SYSTEM_ALIASES.get(system);
    if (alias != null) {
      return alias;
    }
    if (system.isEmpty()) {
      return "unknown";
    }
    return cut(SYSTEM_BAD.matcher(system).replaceAll("_"), 64);
  }

  /** The target: the host (with a non-default port) of an HTTP call, else the name as given. */
  public static String target(String kind, String value) {
    String target = text(value);
    if ("http".equals(kind)) {
      return cut(httpHost(target), 255);
    }
    return cut(CONTROL.matcher(target).replaceAll(""), 255);
  }

  /** The operation: an HTTP method, or the first keyword of a statement; {@code OTHER} when neither. */
  public static String operation(String kind, String value) {
    String operation = text(value).toUpperCase(Locale.ROOT);
    if (operation.isEmpty()) {
      return "";
    }
    if ("http".equals(kind)) {
      return HTTP_METHODS.contains(operation) ? operation : "OTHER";
    }
    operation = OPERATION_END.split(operation, 2)[0];
    if (operation.isEmpty() || operation.length() > 32 || !OPERATION_OK.matcher(operation).matches()) {
      return "OTHER";
    }
    return operation;
  }

  private static String httpHost(String value) {
    String scheme = "";
    int schemeEnd = value.indexOf("://");
    if (schemeEnd >= 0) {
      scheme = value.substring(0, schemeEnd).toLowerCase(Locale.ROOT);
      value = value.substring(schemeEnd + 3);
    }
    for (int i = 0; i < value.length(); i++) {
      char ch = value.charAt(i);
      if (ch == '/' || ch == '?' || ch == '#') {
        value = value.substring(0, i);
        break;
      }
    }
    value = value.substring(value.lastIndexOf('@') + 1).toLowerCase(Locale.ROOT);
    String host = value;
    String port = "";
    if (value.startsWith("[")) {
      int end = value.indexOf(']');
      if (end >= 0 && value.startsWith(":", end + 1)) {
        host = value.substring(0, end + 1);
        port = value.substring(end + 2);
      }
    } else if (value.indexOf(':') >= 0 && value.indexOf(':') == value.lastIndexOf(':')) {
      host = value.substring(0, value.indexOf(':'));
      port = value.substring(value.indexOf(':') + 1);
    }
    if (host.endsWith(".")) {
      host = host.substring(0, host.length() - 1);
    }
    if (port.isEmpty() || (port.equals("80") && !scheme.equals("https"))
        || (port.equals("443") && !scheme.equals("http"))) {
      return host;
    }
    return host + ":" + port;
  }

  private static String text(String value) {
    return value == null ? "" : value.strip();
  }

  private static String cut(String value, int max) {
    if (value.codePointCount(0, value.length()) <= max) {
      return value;
    }
    return value.substring(0, value.offsetByCodePoints(0, max));
  }

  /** Counts one call. A negative or non-finite {@code durationMs} counts as 0. */
  public void add(String kind, String system, String target, String operation, double durationMs, boolean error) {
    String k = kind(kind);
    List<String> key = List.of(k, system(k, system), target(k, target), operation(k, operation));
    double ms = Double.isFinite(durationMs) && durationMs > 0.0 ? durationMs : 0.0;
    synchronized (groups) {
      Group group = groups.get(key);
      if (group == null) {
        if (groups.size() >= MAX_LIVE_GROUPS) {
          key = List.of(k, "other", "", "");
          group = groups.get(key);
        }
        if (group == null) {
          group = new Group();
          groups.put(key, group);
        }
      }
      group.calls++;
      group.totalMs += ms;
      group.maxMs = Math.max(group.maxMs, ms);
      if (error) {
        group.errors++;
      }
    }
  }

  /** The groups as sent in {@code deps}, folded to {@link #MAX_DEP_GROUPS}. */
  public List<Map<String, Object>> toWire() {
    List<Map.Entry<List<String>, Group>> items = new ArrayList<>();
    synchronized (groups) {
      for (Map.Entry<List<String>, Group> entry : groups.entrySet()) {
        Group copy = new Group();
        copy.calls = entry.getValue().calls;
        copy.totalMs = entry.getValue().totalMs;
        copy.maxMs = entry.getValue().maxMs;
        copy.errors = entry.getValue().errors;
        items.add(Map.entry(entry.getKey(), copy));
      }
    }
    if (items.size() > MAX_DEP_GROUPS) {
      items.sort((a, b) -> Double.compare(b.getValue().totalMs, a.getValue().totalMs));
      Map<List<String>, Group> kept = new LinkedHashMap<>();
      for (Map.Entry<List<String>, Group> item : items.subList(0, FOLD_KEEP)) {
        kept.put(item.getKey(), item.getValue());
      }
      for (Map.Entry<List<String>, Group> item : items.subList(FOLD_KEEP, items.size())) {
        Group rest = kept.computeIfAbsent(List.of(item.getKey().get(0), "other", "", ""), key -> new Group());
        Group value = item.getValue();
        rest.calls += value.calls;
        rest.totalMs += value.totalMs;
        rest.maxMs = Math.max(rest.maxMs, value.maxMs);
        rest.errors += value.errors;
      }
      items = new ArrayList<>(kept.entrySet());
    }
    List<Map<String, Object>> out = new ArrayList<>(items.size());
    for (Map.Entry<List<String>, Group> item : items) {
      Map<String, Object> group = Wire.map();
      group.put("kind", item.getKey().get(0));
      group.put("system", item.getKey().get(1));
      group.put("target", item.getKey().get(2));
      group.put("operation", item.getKey().get(3));
      group.put("calls", item.getValue().calls);
      group.put("total_ms", round3(item.getValue().totalMs));
      group.put("max_ms", round3(item.getValue().maxMs));
      group.put("errors", item.getValue().errors);
      out.add(group);
    }
    return out;
  }

  private static double round3(double value) {
    return Math.round(value * 1000.0) / 1000.0;
  }
}
