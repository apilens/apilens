package ai.apilens.llm;

import ai.apilens.Redactor;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.TreeMap;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Opt-in LLM content capture (P8.2, spec D9 and A21): the prompt messages and the reply of a
 * chat-like call, normalised to one shape for every provider, with base64 media replaced by size
 * and hash markers, secrets redacted and the whole capped.
 *
 * <p>Shape: {@code {messages: [Message], reply: Message|null, truncated}} where a message is
 * {@code {role, text, name?, tool_call_id?, tool_calls?: [{id?, name, arguments}], truncated?}}.
 * The golden {@code content_cases} in {@code test/fixtures/llm/cases.json} pin the output for
 * every SDK. Nothing here logs: prompts and replies never reach a log line. Callers wrap every
 * step so a failure costs only the content, never the call record or the app's call.
 */
final class LlmContent {
  /** Largest {@code text} or {@code arguments}, in UTF-8 bytes. */
  static final int MAX_STRING_BYTES = 65536;
  /** Largest sum of every {@code text} and {@code arguments} of one call, in UTF-8 bytes. */
  static final int MAX_CALL_BYTES = 262144;
  /** Appended to a string the caps cut (not counted against them). */
  static final String TRUNCATED_MARKER = "…[truncated]";
  /** Fixed bytes per message in the queue-size estimate. */
  private static final int MESSAGE_OVERHEAD_BYTES = 48;

  // The contract's regex minus the email and JWT alternatives (matched by findEmail and findJwt in
  // linear time: a backtracking engine is quadratic on them over long runs), with \b spelled as
  // ASCII lookarounds: each alternative starts (and AKIA ends) with a word character, so this is
  // \b exactly as JS, Go RE2 and Python (on ASCII) read it, on any JDK. What is left is linear:
  // each alternative either succeeds on its first long run or fails within a bounded length.
  private static final String NOT_WORD_BEFORE = "(?<![A-Za-z0-9_])";
  private static final Pattern SECRETS = Pattern.compile(
      NOT_WORD_BEFORE + "(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}"
          + "|" + NOT_WORD_BEFORE + "(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{10,}"
          + "|" + NOT_WORD_BEFORE + "AKIA[0-9A-Z]{16}(?![A-Za-z0-9_])"
          + "|" + NOT_WORD_BEFORE + "AIza[0-9A-Za-z_-]{35}"
          + "|" + NOT_WORD_BEFORE + "gh[pousr]_[A-Za-z0-9]{20,}"
          + "|" + NOT_WORD_BEFORE + "xox[abprs]-[A-Za-z0-9-]{10,}");

  private static final ObjectMapper JSON = LlmProviders.JSON;
  // Only a string that is a JSON object or array and nothing else goes through the body-field
  // rules (Python's json.loads): trailing text is not silently dropped.
  private static final ObjectMapper STRICT =
      new ObjectMapper().enable(DeserializationFeature.FAIL_ON_TRAILING_TOKENS);

  /** Test seam: runs before the content is built (a failure there must cost only the content). */
  static volatile Runnable beforeBuild;

  private LlmContent() {}

  /** True when the capturing client sends content. */
  static boolean enabled() {
    LlmContext.Recorder rec = LlmContext.recorder();
    try {
      return rec != null && rec.client().config().captureLlmContent();
    } catch (RuntimeException ex) {
      return false;
    }
  }

  /** True for the APIs whose calls carry chat content; embeddings, images, legacy completions and InvokeModel do not. */
  static boolean supports(String api) {
    return switch (api) {
      case LlmProviders.OPENAI_CHAT, LlmProviders.OPENAI_RESPONSES, LlmProviders.ANTHROPIC_MESSAGES,
          LlmProviders.GEMINI, LlmProviders.BEDROCK_CONVERSE, LlmProviders.OLLAMA, LlmProviders.COHERE_CHAT -> true;
      default -> false;
    };
  }

  // ---- the normalised shape ------------------------------------------------------

  static final class Tool {
    String id = "";
    String name = "";
    String arguments = "";

    Tool(String id, String name, String arguments) {
      this.id = id == null ? "" : id;
      this.name = name == null ? "" : name;
      this.arguments = arguments == null ? "" : arguments;
    }
  }

  static final class Message {
    final String role;
    String text = "";
    String name = "";
    String toolCallId = "";
    final List<Tool> toolCalls = new ArrayList<>();
    boolean truncated;

    Message(String role) {
      this.role = role;
    }

    Message text(String value) {
      this.text = value == null ? "" : value;
      return this;
    }
  }

  /** The text and media parts of one message, joined with a newline in order. */
  private static final class Parts {
    final List<String> items = new ArrayList<>();

    void add(String value) {
      if (value != null) {
        items.add(value);
      }
    }

    boolean isEmpty() {
      return items.isEmpty();
    }

    String join() {
      return String.join("\n", items);
    }
  }

  // ---- building the wire content ---------------------------------------------------

  /**
   * The wire {@code content}, its size in bytes for the queue estimate, and the bytes of every
   * kept {@code text} and {@code arguments} (what the per-request held-content bound counts).
   */
  record Built(Map<String, Object> content, int bytes, int textBytes) {}

  /**
   * Redacts and caps {@code messages} and {@code reply} (both changed in place) into the wire
   * content. {@code redactor} carries the body-field rules (defaults plus the app's patterns).
   */
  static Built build(List<Message> messages, Message reply, Redactor redactor) {
    Runnable hook = beforeBuild;
    if (hook != null) {
      hook.run();
    }
    Redactor fields = redactor == null ? new Redactor() : redactor;
    // Redaction (media markers were placed while normalising): JSON text value by value (the
    // body-field rules on tool arguments and tool results), anything else as raw text.
    List<Message> all = new ArrayList<>(messages);
    if (reply != null) {
      all.add(reply);
    }
    for (Message m : all) {
      m.text = redactValue(m.text, m.role.equals("tool") ? fields : null);
      for (Tool t : m.toolCalls) {
        t.arguments = redactValue(t.arguments, fields);
      }
    }
    // Caps (A2): the reply, then the system prompt (the first message), then the other messages
    // from the newest to the oldest, so the oldest turns are cut first. The order sent is kept.
    List<Message> order = new ArrayList<>(all.size());
    if (reply != null) {
      order.add(reply);
    }
    int first = 0;
    if (!messages.isEmpty() && messages.get(0).role.equals("system")) {
      order.add(messages.get(0));
      first = 1;
    }
    for (int i = messages.size() - 1; i >= first; i--) {
      order.add(messages.get(i));
    }
    int[] budget = {MAX_CALL_BYTES};
    boolean truncated = false;
    int bytes = 0;
    for (Message m : order) {
      m.text = cap(m.text, budget, m);
      for (Tool t : m.toolCalls) {
        t.arguments = cap(t.arguments, budget, m);
      }
      truncated |= m.truncated;
      bytes += MESSAGE_OVERHEAD_BYTES + utf8Length(m.text) + m.name.length() + m.toolCallId.length();
      for (Tool t : m.toolCalls) {
        bytes += MESSAGE_OVERHEAD_BYTES + utf8Length(t.arguments) + t.id.length() + t.name.length();
      }
    }
    Map<String, Object> content = new LinkedHashMap<>();
    List<Object> wireMessages = new ArrayList<>(messages.size());
    for (Message m : messages) {
      wireMessages.add(wire(m));
    }
    content.put("messages", wireMessages);
    content.put("reply", reply == null ? null : wire(reply));
    content.put("truncated", truncated);
    return new Built(content, bytes, MAX_CALL_BYTES - budget[0]);
  }

  private static Map<String, Object> wire(Message m) {
    Map<String, Object> out = new LinkedHashMap<>();
    out.put("role", m.role);
    out.put("text", m.text);
    if (!m.name.isEmpty()) {
      out.put("name", m.name);
    }
    if (!m.toolCallId.isEmpty()) {
      out.put("tool_call_id", m.toolCallId);
    }
    if (!m.toolCalls.isEmpty()) {
      List<Object> tools = new ArrayList<>(m.toolCalls.size());
      for (Tool t : m.toolCalls) {
        Map<String, Object> tool = new LinkedHashMap<>();
        if (!t.id.isEmpty()) {
          tool.put("id", t.id);
        }
        tool.put("name", t.name);
        tool.put("arguments", t.arguments);
        tools.add(tool);
      }
      out.put("tool_calls", tools);
    }
    if (m.truncated) {
      out.put("truncated", true);
    }
    return out;
  }

  /** JSON strings nested in JSON strings are decoded down to this depth (the text is depth 1). */
  static final int MAX_NESTED_JSON = 3;

  /**
   * Redaction of one {@code text} or {@code arguments} (contract v2 A1, v3 B3). A value that,
   * trimmed, parses as JSON (an object, an array or a string) is walked at depth 1: every object
   * key is scanned; {@code fields}, when given (tool arguments and tool results), masks the value
   * of a key matching the body-field rules (checked on the original key); every decoded string
   * value is scanned, or, when it is itself JSON (an object or an array) and the depth is below
   * {@link #MAX_NESTED_JSON}, walked one level deeper and put back compact if anything changed.
   * The text is re-serialised compactly only when something changed, otherwise kept byte for
   * byte. Anything else gets the escape-aware scan on its raw text: text is never left unscanned.
   */
  static String redactValue(String value, Redactor fields) {
    if (value == null || value.isEmpty()) {
      return value == null ? "" : value;
    }
    String trimmed = pyStrip(value);
    if (!trimmed.isEmpty() && "{[\"".indexOf(trimmed.charAt(0)) >= 0) {
      JsonNode node = parseStrict(trimmed);
      if (node != null && (node.isObject() || node.isArray() || node.isTextual())) {
        JsonNode out = node.isTextual() ? textValue(node, fields, 1) : walk(node, fields, 1);
        return out.equals(node) ? value : writeCompact(out);
      }
    }
    return redactText(value);
  }

  private static JsonNode parseStrict(String text) {
    try {
      return STRICT.readTree(text);
    } catch (JsonProcessingException ex) {
      return null;
    }
  }

  private static JsonNode walk(JsonNode node, Redactor fields, int depth) {
    if (node.isObject()) {
      com.fasterxml.jackson.databind.node.ObjectNode copy = JSON.createObjectNode();
      var entries = node.fields();
      while (entries.hasNext()) {
        Map.Entry<String, JsonNode> entry = entries.next();
        JsonNode child = entry.getValue();
        String key = redactText(entry.getKey());
        // The body redactor's rule on the original key: its value (not null or a boolean) is
        // masked whole.
        if (fields != null && !child.isNull() && !child.isBoolean() && fields.matchesBodyField(entry.getKey())) {
          copy.put(key, Redactor.REDACTED);
        } else {
          copy.set(key, walk(child, fields, depth));
        }
      }
      return copy;
    }
    if (node.isArray()) {
      com.fasterxml.jackson.databind.node.ArrayNode copy = JSON.createArrayNode();
      for (JsonNode child : node) {
        copy.add(walk(child, fields, depth));
      }
      return copy;
    }
    if (node.isTextual()) {
      return textValue(node, fields, depth);
    }
    return node;
  }

  /** A decoded string value: JSON inside it is walked within the depth limit, anything else scanned. */
  private static JsonNode textValue(JsonNode node, Redactor fields, int depth) {
    String text = node.asText();
    if (depth < MAX_NESTED_JSON) {
      String trimmed = pyStrip(text);
      if (trimmed.isEmpty() || trimmed.charAt(0) == '{' || trimmed.charAt(0) == '[') {
        JsonNode inner = parseStrict(trimmed);
        if (inner != null) {
          JsonNode walked = walk(inner, fields, depth + 1);
          return walked.equals(inner) ? node : JSON.getNodeFactory().textNode(writeCompact(walked));
        }
      }
    }
    String redacted = redactText(text);
    return redacted.equals(text) ? node : JSON.getNodeFactory().textNode(redacted);
  }

  /** Python's {@code str.strip()}: drops leading and trailing Unicode whitespace. */
  static String pyStrip(String value) {
    int start = 0;
    int end = value.length();
    while (start < end && pyIsSpace(value.charAt(start))) {
      start++;
    }
    while (end > start && pyIsSpace(value.charAt(end - 1))) {
      end--;
    }
    return value.substring(start, end);
  }

  private static boolean pyIsSpace(char c) {
    return (c >= 0x09 && c <= 0x0d) || (c >= 0x1c && c <= 0x20) || c == 0x85 || c == 0xa0 || c == 0x1680
        || (c >= 0x2000 && c <= 0x200a) || c == 0x2028 || c == 0x2029 || c == 0x202f || c == 0x205f
        || c == 0x3000;
  }

  /**
   * Compact JSON as every SDK writes it: no whitespace, keys in received order, non-ASCII kept,
   * the two-character escapes for quote, backslash, newline, carriage return, tab, backspace and
   * form feed, and lower-case backslash-u00xx escapes for other control characters (Python's
   * {@code json.dumps(separators=(",", ":"), ensure_ascii=False)}).
   */
  static String writeCompact(JsonNode node) {
    StringBuilder out = new StringBuilder();
    writeCompact(node, out);
    return out.toString();
  }

  private static void writeCompact(JsonNode node, StringBuilder out) {
    if (node == null || node.isMissingNode()) {
      out.append("null");
    } else if (node.isObject()) {
      out.append('{');
      boolean firstField = true;
      var entries = node.fields();
      while (entries.hasNext()) {
        Map.Entry<String, JsonNode> entry = entries.next();
        if (!firstField) {
          out.append(',');
        }
        firstField = false;
        writeString(entry.getKey(), out);
        out.append(':');
        writeCompact(entry.getValue(), out);
      }
      out.append('}');
    } else if (node.isArray()) {
      out.append('[');
      for (int i = 0; i < node.size(); i++) {
        if (i > 0) {
          out.append(',');
        }
        writeCompact(node.get(i), out);
      }
      out.append(']');
    } else if (node.isTextual()) {
      writeString(node.asText(), out);
    } else {
      out.append(node.toString()); // numbers, booleans, null
    }
  }

  private static final char BACKSLASH = 92;

  private static void writeString(String value, StringBuilder out) {
    out.append('"');
    for (int i = 0; i < value.length(); i++) {
      char c = value.charAt(i);
      switch (c) {
        case '"' -> out.append(BACKSLASH).append('"');
        case BACKSLASH -> out.append(BACKSLASH).append(BACKSLASH);
        case '\n' -> out.append(BACKSLASH).append('n');
        case '\r' -> out.append(BACKSLASH).append('r');
        case '\t' -> out.append(BACKSLASH).append('t');
        case '\b' -> out.append(BACKSLASH).append('b');
        case '\f' -> out.append(BACKSLASH).append('f');
        default -> {
          if (c < 0x20) {
            out.append(BACKSLASH).append("u00")
                .append(Character.forDigit(c >> 4, 16)).append(Character.forDigit(c & 0xf, 16));
          } else {
            out.append(c);
          }
        }
      }
    }
    out.append('"');
  }

  /**
   * Replaces every match of the contract's secrets regex with {@code [redacted]}: emails, OpenAI
   * style keys, AWS access keys, GitHub and Slack tokens, JWTs. Leftmost match first, the
   * alternatives in the regex's order at one position, like {@code Matcher.replaceAll}.
   */
  /**
   * {@code value} with every leftmost, non-overlapping match of the escape pattern (a backslash
   * then one of n r t b f, or u and 4 hex digits) replaced by as many spaces; {@code value}
   * itself when it has none.
   */
  static String escapeView(String value) {
    if (value.indexOf('\\') < 0) {
      return value;
    }
    char[] view = value.toCharArray();
    int n = view.length;
    int i = 0;
    while (i < n) {
      if (view[i] != '\\' || i + 1 >= n) {
        i++;
        continue;
      }
      char next = value.charAt(i + 1);
      int length = 0;
      if (next == 'n' || next == 'r' || next == 't' || next == 'b' || next == 'f') {
        length = 2;
      } else if (next == 'u' && i + 5 < n && isHex(value.charAt(i + 2)) && isHex(value.charAt(i + 3))
          && isHex(value.charAt(i + 4)) && isHex(value.charAt(i + 5))) {
        length = 6;
      }
      if (length == 0) {
        i++;
        continue;
      }
      java.util.Arrays.fill(view, i, i + length, ' ');
      i += length;
    }
    return new String(view);
  }

  private static boolean isHex(char c) {
    return (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F');
  }

  static String redactText(String value) {
    if (value == null || value.isEmpty()) {
      return value == null ? "" : value;
    }
    // Escape-aware (B1): the pattern runs on a view where every JSON escape (\n \r \t \b \f,
    // and a u-escape with 4 hex digits) is blanked to spaces of the same length, so an escape is
    // a word boundary; matched spans are replaced in the original text.
    String view = escapeView(value);
    Matcher others = SECRETS.matcher(view);
    StringBuilder out = null;
    int pos = 0;
    int copied = 0;
    int[] email = null;
    int otherStart = -2;
    int otherEnd = -1;
    int[] jwt = null;
    JwtRuns runs = new JwtRuns();
    int n = value.length();
    while (pos < n) {
      if (email == null || (email[0] >= 0 && email[0] < pos)) {
        email = findEmail(view, pos); // {-1, -1} stays: no email further on either
      }
      if (jwt == null || (jwt[0] >= 0 && jwt[0] < pos)) {
        jwt = findJwt(view, pos, runs);
      }
      if (otherStart != -1 && otherStart < pos) {
        if (others.find(pos)) {
          otherStart = others.start();
          otherEnd = others.end();
        } else {
          otherStart = -1;
        }
      }
      // Leftmost start wins; at one start the alternatives' order (email, the regex's, JWT).
      int start = -1;
      int end = -1;
      if (email[0] >= 0) {
        start = email[0];
        end = email[1];
      }
      if (otherStart >= 0 && (start < 0 || otherStart < start)) {
        start = otherStart;
        end = otherEnd;
      }
      if (jwt[0] >= 0 && (start < 0 || jwt[0] < start)) {
        start = jwt[0];
        end = jwt[1];
      }
      if (start < 0) {
        break;
      }
      if (out == null) {
        out = new StringBuilder(n);
      }
      out.append(value, copied, start).append(Redactor.REDACTED);
      copied = end;
      pos = end;
    }
    if (out == null) {
      return value;
    }
    return out.append(value, copied, n).toString();
  }

  private static boolean isLocal(char c) {
    return (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9')
        || c == '.' || c == '_' || c == '%' || c == '+' || c == '-';
  }

  private static boolean isDomain(char c) {
    return (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '.' || c == '-';
  }

  private static boolean isLetter(char c) {
    return (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z');
  }

  private static boolean isJwt(char c) {
    return (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '_' || c == '-';
  }

  /**
   * Run ends of the three JWT segments. Each segment's queries only move forward (candidates are
   * met in order), so with one cached run per segment every character is scanned a bounded
   * number of times.
   */
  static final class JwtRuns {
    final Run first = new Run();
    final Run second = new Run();
    final Run third = new Run();
  }

  /** The end of the last {@code [A-Za-z0-9_-]} run measured. */
  static final class Run {
    private int from = -1;
    private int end = -1;

    /** End of the run of JWT characters starting at {@code at} (at itself when none). */
    int end(String s, int at) {
      if (from >= 0 && at >= from && at <= end) {
        return end; // inside the run measured last: same end
      }
      int e = at;
      while (e < s.length() && isJwt(s.charAt(e))) {
        e++;
      }
      from = at;
      end = e;
      return e;
    }
  }

  /**
   * The leftmost match of {@code \beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}} at or
   * after {@code from}, as {@code {start, end}} ({@code {-1, -1}} when none), in linear time. The
   * class has no '.', so each segment is its whole run (backtracking cannot find a '.' inside
   * it), and every start inside one run shares that run's end.
   */
  static int[] findJwt(String s, int from, JwtRuns runs) {
    int n = s.length();
    int i = s.indexOf("eyJ", from);
    while (i >= 0) {
      boolean boundary = i == 0 || !isJwtWord(s.charAt(i - 1));
      if (boundary) {
        int e1 = runs.first.end(s, i + 3);
        if (e1 - (i + 3) >= 8 && e1 < n && s.charAt(e1) == '.') {
          int e2 = runs.second.end(s, e1 + 1);
          if (e2 - (e1 + 1) >= 8 && e2 < n && s.charAt(e2) == '.') {
            int e3 = runs.third.end(s, e2 + 1);
            if (e3 - (e2 + 1) >= 8) {
              return new int[] {i, e3};
            }
          }
        }
      }
      i = s.indexOf("eyJ", i + 1);
    }
    return new int[] {-1, -1};
  }

  private static boolean isJwtWord(char c) {
    return (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '_';
  }

  /**
   * The leftmost match of {@code [A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}} at or after
   * {@code from}, as {@code {start, end}} ({@code {-1, -1}} when none), in linear time: a regex
   * engine retries every start inside a long run of local-part characters.
   */
  static int[] findEmail(String s, int from) {
    int n = s.length();
    int i = from;
    while (i < n) {
      if (!isLocal(s.charAt(i))) {
        i++;
        continue;
      }
      int b = i;
      while (b < n && isLocal(s.charAt(b))) {
        b++;
      }
      // '@' is not a local-part character: a match starting anywhere in [i, b) needs it at b.
      if (b < n && s.charAt(b) == '@') {
        int end = domainEnd(s, b + 1);
        if (end > 0) {
          return new int[] {i, end};
        }
      }
      i = b;
    }
    return new int[] {-1, -1};
  }

  /** End of {@code [A-Za-z0-9.-]+\.[A-Za-z]{2,}} matched greedily at {@code j}, or -1. */
  private static int domainEnd(String s, int j) {
    int n = s.length();
    int e = j;
    while (e < n && isDomain(s.charAt(e))) {
      e++;
    }
    // The greedy run backs off to the last '.' (at j+1 or later) followed by two or more letters.
    for (int k = e - 1; k > j; k--) {
      if (s.charAt(k) != '.') {
        continue;
      }
      int letters = k + 1;
      while (letters < n && isLetter(s.charAt(letters))) {
        letters++;
      }
      if (letters - (k + 1) >= 2) {
        return letters;
      }
    }
    return -1;
  }

  /** Caps {@code value} at {@code min(65536, budget)} bytes, marking {@code owner} when cut. */
  private static String cap(String value, int[] budget, Message owner) {
    int limit = Math.min(MAX_STRING_BYTES, budget[0]);
    Cut cut = cut(value, limit);
    budget[0] -= cut.keptBytes;
    if (cut.cut) {
      owner.truncated = true;
    }
    return cut.value;
  }

  record Cut(String value, int keptBytes, boolean cut) {}

  /**
   * {@code value} when its UTF-8 encoding fits {@code limit} bytes; otherwise its longest prefix
   * that fits (never splitting a code point) followed by {@code …[truncated]}.
   */
  static Cut cut(String value, int limit) {
    int total = utf8Length(value);
    if (total <= limit) {
      return new Cut(value, total, false);
    }
    int bytes = 0;
    int i = 0;
    while (i < value.length()) {
      int cp = value.codePointAt(i);
      int size = utf8Size(cp);
      if (bytes + size > limit) {
        break;
      }
      bytes += size;
      i += Character.charCount(cp);
    }
    return new Cut(value.substring(0, i) + TRUNCATED_MARKER, bytes, true);
  }

  /** UTF-8 length; a lone surrogate counts as U+FFFD (3 bytes), as an encoder would write it. */
  static int utf8Length(String value) {
    int total = 0;
    for (int i = 0; i < value.length(); ) {
      int cp = value.codePointAt(i);
      total += utf8Size(cp);
      i += Character.charCount(cp);
    }
    return total;
  }

  private static int utf8Size(int cp) {
    if (cp < 0x80) {
      return 1;
    }
    if (cp < 0x800) {
      return 2;
    }
    if (cp < 0x10000) {
      return 3;
    }
    return 4;
  }

  // ---- media markers -------------------------------------------------------------

  /** {@code [<kind> <KB> KB sha256:<h12>]} for a base64 payload: its bytes never leave the process. */
  static String marker(String kind, String base64) {
    String b64 = base64 == null ? "" : base64;
    long decoded = (long) b64.length() * 3 / 4;
    long kb = Math.max(1, (decoded + 1023) / 1024);
    return "[" + kind + " " + kb + " KB sha256:" + sha256Hex(b64).substring(0, 12) + "]";
  }

  private static String sha256Hex(String value) {
    try {
      byte[] digest = MessageDigest.getInstance("SHA-256").digest(value.getBytes(StandardCharsets.ISO_8859_1));
      StringBuilder hex = new StringBuilder(digest.length * 2);
      for (byte b : digest) {
        hex.append(Character.forDigit((b >> 4) & 0xf, 16)).append(Character.forDigit(b & 0xf, 16));
      }
      return hex.toString();
    } catch (NoSuchAlgorithmException ex) {
      throw new IllegalStateException("no SHA-256", ex);
    }
  }

  /** The payload of a data URL (after its first comma), or {@code null} when {@code url} is not one. */
  private static String dataPayload(String url) {
    if (url == null || !url.regionMatches(true, 0, "data:", 0, 5)) {
      return null;
    }
    int comma = url.indexOf(',');
    return comma < 0 ? "" : url.substring(comma + 1);
  }

  private static boolean remote(String url) {
    return url != null && (url.regionMatches(true, 0, "http://", 0, 7) || url.regionMatches(true, 0, "https://", 0, 8));
  }

  /** An image reference: a data URL becomes its marker, anything else (a URL, a file id) {@code [image]}. */
  private static String imageRef(String url) {
    String payload = dataPayload(url);
    return payload != null ? marker("image", payload) : "[image]";
  }

  /** File data: a data URL or bare base64 becomes its marker; a remote URL {@code [file]}. */
  private static String fileData(String data) {
    if (data == null || data.isEmpty() || remote(data)) {
      return "[file]";
    }
    String payload = dataPayload(data);
    return marker("file", payload != null ? payload : data);
  }

  /** The marker kind of a MIME type: image, audio, else file. */
  private static String kindOf(String mime) {
    String m = mime == null ? "" : mime.toLowerCase(java.util.Locale.ROOT);
    if (m.startsWith("image/")) {
      return "image";
    }
    if (m.startsWith("audio/")) {
      return "audio";
    }
    return "file";
  }

  // ---- JSON helpers ------------------------------------------------------------------

  private static String str(JsonNode value) {
    return value != null && value.isTextual() ? value.asText() : "";
  }

  private static JsonNode field(JsonNode node, String camel, String snake) {
    if (node == null) {
      return null;
    }
    JsonNode value = node.get(camel);
    return value != null && !value.isNull() ? value : node.get(snake);
  }

  private static Iterable<JsonNode> list(JsonNode value) {
    return value != null && value.isArray() ? value : List.of();
  }

  private static boolean isObject(JsonNode value) {
    return value != null && value.isObject();
  }

  /** Compact JSON: no whitespace, keys in received order, non-ASCII kept; {@code {}} when absent. */
  static String compact(JsonNode value) {
    if (value == null || value.isMissingNode()) {
      return "{}";
    }
    return writeCompact(value);
  }

  /** Tool arguments as sent: a string as is, anything else as compact JSON. */
  private static String arguments(JsonNode value) {
    if (value == null || value.isNull() || value.isMissingNode()) {
      return "";
    }
    return value.isTextual() ? value.asText() : compact(value);
  }

  /** Streamed partial JSON, made compact when it parses (as the non-streamed form would be). */
  private static String compactPartial(String partial, JsonNode startInput) {
    if (partial.isEmpty()) {
      return compact(startInput);
    }
    try {
      JsonNode node = JSON.readTree(partial);
      return node == null ? partial : compact(node);
    } catch (JsonProcessingException ex) {
      return partial;
    }
  }

  private static String chatRole(String role) {
    return switch (role) {
      case "system", "developer" -> "system";
      case "assistant", "model" -> "assistant";
      case "tool", "function" -> "tool";
      default -> "user";
    };
  }

  // ---- requests ------------------------------------------------------------------------

  /**
   * The input messages of a request, in order, or {@code null} when the request carries no chat
   * content (an Ollama {@code /api/generate} prompt).
   */
  static List<Message> messages(String api, JsonNode request) {
    List<Message> out = new ArrayList<>();
    if (!isObject(request)) {
      return out;
    }
    switch (api) {
      case LlmProviders.OPENAI_CHAT, LlmProviders.COHERE_CHAT -> openaiMessages(request, out);
      case LlmProviders.OLLAMA -> {
        if (!request.path("messages").isArray()) {
          return null;
        }
        openaiMessages(request, out);
      }
      case LlmProviders.OPENAI_RESPONSES -> responsesMessages(request, out);
      case LlmProviders.ANTHROPIC_MESSAGES -> anthropicMessages(request, out);
      case LlmProviders.GEMINI -> geminiMessages(request, out);
      case LlmProviders.BEDROCK_CONVERSE -> converseMessages(request, out);
      default -> {
        return null;
      }
    }
    return out;
  }

  // OpenAI chat and the APIs that copy it (Azure, OpenRouter, Groq, ..., Cohere v2, Ollama /api/chat).
  private static void openaiMessages(JsonNode request, List<Message> out) {
    for (JsonNode m : list(request.get("messages"))) {
      if (!isObject(m)) {
        continue;
      }
      Message msg = openaiMessage(m, chatRole(str(m.get("role"))));
      out.add(msg);
    }
  }

  private static Message openaiMessage(JsonNode m, String role) {
    Message msg = new Message(role);
    Parts parts = new Parts();
    openaiContent(m.get("content"), parts);
    // Ollama: base64 images next to the text.
    for (JsonNode image : list(m.get("images"))) {
      if (image.isTextual()) {
        parts.add(marker("image", image.asText()));
      }
    }
    msg.text(parts.join());
    msg.name = str(m.get("name"));
    if (msg.name.isEmpty()) {
      msg.name = str(m.get("tool_name")); // Ollama tool results
    }
    if (role.equals("tool")) {
      msg.toolCallId = str(m.get("tool_call_id"));
    }
    openaiToolCalls(m.get("tool_calls"), msg);
    return msg;
  }

  private static void openaiToolCalls(JsonNode calls, Message msg) {
    for (JsonNode call : list(calls)) {
      if (!isObject(call)) {
        continue;
      }
      JsonNode fn = call.get("function");
      msg.toolCalls.add(new Tool(str(call.get("id")), str(fn == null ? null : fn.get("name")),
          arguments(fn == null ? null : fn.get("arguments"))));
    }
  }

  private static void openaiContent(JsonNode content, Parts parts) {
    if (content == null || content.isNull()) {
      return;
    }
    if (content.isTextual()) {
      parts.add(content.asText());
      return;
    }
    for (JsonNode part : list(content)) {
      if (part.isTextual()) {
        parts.add(part.asText());
        continue;
      }
      if (!isObject(part)) {
        continue;
      }
      switch (str(part.get("type"))) {
        case "text", "input_text", "output_text" -> parts.add(str(part.get("text")));
        case "image_url" -> {
          JsonNode image = part.get("image_url");
          parts.add(imageRef(image != null && image.isTextual() ? image.asText() : str(image == null ? null : image.get("url"))));
        }
        case "input_audio" -> {
          JsonNode audio = part.get("input_audio");
          parts.add(marker("audio", str(audio == null ? null : audio.get("data"))));
        }
        case "file" -> {
          JsonNode file = part.get("file");
          parts.add(fileData(str(file == null ? null : file.get("file_data"))));
        }
        default -> {
          // unknown parts (refusal, documents, ...) are skipped
        }
      }
    }
  }

  // OpenAI Responses.
  private static void responsesMessages(JsonNode request, List<Message> out) {
    String instructions = str(request.get("instructions"));
    if (!instructions.isEmpty()) {
      out.add(new Message("system").text(instructions));
    }
    JsonNode input = request.get("input");
    if (input != null && input.isTextual()) {
      out.add(new Message("user").text(input.asText()));
      return;
    }
    for (JsonNode item : list(input)) {
      if (!isObject(item)) {
        continue;
      }
      String type = str(item.get("type"));
      if (type.equals("function_call")) {
        Message msg = new Message("assistant");
        msg.toolCalls.add(new Tool(str(item.get("call_id")), str(item.get("name")), arguments(item.get("arguments"))));
        out.add(msg);
      } else if (type.equals("function_call_output")) {
        Message msg = new Message("tool");
        msg.toolCallId = str(item.get("call_id"));
        JsonNode output = item.get("output");
        if (output != null && output.isTextual()) {
          msg.text(output.asText());
        } else {
          Parts parts = new Parts();
          responsesContent(output, parts);
          msg.text(parts.join());
        }
        out.add(msg);
      } else if ((type.isEmpty() || type.equals("message")) && item.has("role")) {
        Message msg = new Message(chatRole(str(item.get("role"))));
        Parts parts = new Parts();
        responsesContent(item.get("content"), parts);
        msg.text(parts.join());
        out.add(msg);
      }
      // reasoning, web_search_call, ...: skipped
    }
  }

  private static void responsesContent(JsonNode content, Parts parts) {
    if (content == null || content.isNull()) {
      return;
    }
    if (content.isTextual()) {
      parts.add(content.asText());
      return;
    }
    for (JsonNode part : list(content)) {
      if (!isObject(part)) {
        continue;
      }
      switch (str(part.get("type"))) {
        case "input_text", "output_text", "text" -> parts.add(str(part.get("text")));
        case "input_image" -> {
          JsonNode url = part.get("image_url");
          parts.add(url != null && url.isTextual() ? imageRef(url.asText()) : "[image]");
        }
        case "input_file" -> {
          String data = str(part.get("file_data"));
          parts.add(data.isEmpty() ? "[file]" : fileData(data));
        }
        case "input_audio" -> {
          JsonNode audio = part.get("input_audio");
          parts.add(marker("audio", str(audio == null ? null : audio.get("data"))));
        }
        default -> {
          // refusal and unknown parts are skipped
        }
      }
    }
  }

  // Anthropic Messages (direct, Vertex; Bedrock InvokeModel is not read).
  private static void anthropicMessages(JsonNode request, List<Message> out) {
    JsonNode system = request.get("system");
    if (system != null && system.isTextual()) {
      out.add(new Message("system").text(system.asText()));
    } else if (system != null && system.isArray() && system.size() > 0) {
      Parts parts = new Parts();
      for (JsonNode block : system) {
        if (isObject(block) && str(block.get("type")).equals("text")) {
          parts.add(str(block.get("text")));
        }
      }
      out.add(new Message("system").text(parts.join()));
    }
    for (JsonNode m : list(request.get("messages"))) {
      if (!isObject(m)) {
        continue;
      }
      String role = str(m.get("role")).equals("assistant") ? "assistant" : "user";
      JsonNode content = m.get("content");
      if (content != null && content.isTextual()) {
        out.add(new Message(role).text(content.asText()));
        continue;
      }
      Message msg = new Message(role);
      Parts parts = new Parts();
      List<Message> results = new ArrayList<>();
      for (JsonNode block : list(content)) {
        if (!isObject(block)) {
          continue;
        }
        switch (str(block.get("type"))) {
          case "text" -> parts.add(str(block.get("text")));
          case "image" -> parts.add(anthropicMedia(block.get("source"), "image", "[image]"));
          case "document" -> parts.add(anthropicMedia(block.get("source"), "file", "[file]"));
          case "tool_use" -> msg.toolCalls.add(
              new Tool(str(block.get("id")), str(block.get("name")), compact(block.get("input"))));
          case "tool_result" -> {
            Message result = new Message("tool");
            result.toolCallId = str(block.get("tool_use_id"));
            JsonNode inner = block.get("content");
            if (inner != null && inner.isTextual()) {
              result.text(inner.asText());
            } else {
              Parts innerParts = new Parts();
              for (JsonNode b : list(inner)) {
                if (!isObject(b)) {
                  continue;
                }
                switch (str(b.get("type"))) {
                  case "text" -> innerParts.add(str(b.get("text")));
                  case "image" -> innerParts.add(anthropicMedia(b.get("source"), "image", "[image]"));
                  case "document" -> innerParts.add(anthropicMedia(b.get("source"), "file", "[file]"));
                  default -> {
                    // skipped
                  }
                }
              }
              result.text(innerParts.join());
            }
            results.add(result);
          }
          default -> {
            // thinking, redacted_thinking and unknown blocks are skipped
          }
        }
      }
      msg.text(parts.join());
      out.addAll(results);
      if (results.isEmpty() || !parts.isEmpty() || !msg.toolCalls.isEmpty()) {
        out.add(msg);
      }
    }
  }

  private static String anthropicMedia(JsonNode source, String kind, String remote) {
    if (isObject(source) && str(source.get("type")).equals("base64")) {
      return marker(kind, str(source.get("data")));
    }
    return remote;
  }

  // Gemini generateContent / streamGenerateContent (AI Studio and Vertex).
  private static void geminiMessages(JsonNode request, List<Message> out) {
    JsonNode system = field(request, "systemInstruction", "system_instruction");
    if (isObject(system)) {
      Parts parts = new Parts();
      for (JsonNode part : list(system.get("parts"))) {
        if (isObject(part) && part.has("text")) {
          parts.add(str(part.get("text")));
        }
      }
      out.add(new Message("system").text(parts.join()));
    }
    for (JsonNode c : list(request.get("contents"))) {
      if (!isObject(c)) {
        continue;
      }
      Message msg = new Message(str(c.get("role")).equals("model") ? "assistant" : "user");
      Parts parts = new Parts();
      List<Message> results = new ArrayList<>();
      geminiParts(c.get("parts"), msg, parts, results);
      msg.text(parts.join());
      out.addAll(results);
      if (results.isEmpty() || !parts.isEmpty() || !msg.toolCalls.isEmpty()) {
        out.add(msg);
      }
    }
  }

  private static void geminiParts(JsonNode list, Message msg, Parts parts, List<Message> results) {
    for (JsonNode part : list(list)) {
      if (!isObject(part)) {
        continue;
      }
      if (part.path("thought").asBoolean(false)) {
        continue;
      }
      JsonNode inline = field(part, "inlineData", "inline_data");
      JsonNode file = field(part, "fileData", "file_data");
      JsonNode call = field(part, "functionCall", "function_call");
      JsonNode response = field(part, "functionResponse", "function_response");
      if (part.has("text")) {
        parts.add(str(part.get("text")));
      } else if (isObject(inline)) {
        parts.add(marker(kindOf(str(field(inline, "mimeType", "mime_type"))), str(inline.get("data"))));
      } else if (isObject(file)) {
        parts.add("[file]");
      } else if (isObject(call)) {
        msg.toolCalls.add(new Tool("", str(call.get("name")), compact(call.get("args"))));
      } else if (isObject(response) && results != null) {
        Message result = new Message("tool");
        result.name = str(response.get("name"));
        result.text(compact(response.get("response")));
        results.add(result);
      }
    }
  }

  // Bedrock Converse / ConverseStream.
  private static void converseMessages(JsonNode request, List<Message> out) {
    JsonNode system = request.get("system");
    if (system != null && system.isArray()) {
      Parts parts = new Parts();
      for (JsonNode block : system) {
        if (isObject(block) && block.has("text")) {
          parts.add(str(block.get("text")));
        }
      }
      if (!parts.isEmpty()) {
        out.add(new Message("system").text(parts.join()));
      }
    }
    for (JsonNode m : list(request.get("messages"))) {
      if (!isObject(m)) {
        continue;
      }
      Message msg = new Message(str(m.get("role")).equals("assistant") ? "assistant" : "user");
      Parts parts = new Parts();
      List<Message> results = new ArrayList<>();
      converseBlocks(m.get("content"), msg, parts, results);
      msg.text(parts.join());
      out.addAll(results);
      if (results.isEmpty() || !parts.isEmpty() || !msg.toolCalls.isEmpty()) {
        out.add(msg);
      }
    }
  }

  private static void converseBlocks(JsonNode blocks, Message msg, Parts parts, List<Message> results) {
    for (JsonNode block : list(blocks)) {
      if (!isObject(block)) {
        continue;
      }
      if (block.has("text")) {
        parts.add(str(block.get("text")));
      } else if (isObject(block.get("image"))) {
        parts.add(converseMedia(block.get("image"), "image", "[image]"));
      } else if (isObject(block.get("document"))) {
        parts.add(converseMedia(block.get("document"), "file", "[file]"));
      } else if (isObject(block.get("toolUse"))) {
        JsonNode use = block.get("toolUse");
        msg.toolCalls.add(new Tool(str(use.get("toolUseId")), str(use.get("name")), compact(use.get("input"))));
      } else if (isObject(block.get("toolResult")) && results != null) {
        JsonNode result = block.get("toolResult");
        Message tool = new Message("tool");
        tool.toolCallId = str(result.get("toolUseId"));
        Parts inner = new Parts();
        for (JsonNode item : list(result.get("content"))) {
          if (!isObject(item)) {
            continue;
          }
          if (item.has("text")) {
            inner.add(str(item.get("text")));
          } else if (item.has("json")) {
            inner.add(compact(item.get("json")));
          } else if (isObject(item.get("image"))) {
            inner.add(converseMedia(item.get("image"), "image", "[image]"));
          } else if (isObject(item.get("document"))) {
            inner.add(converseMedia(item.get("document"), "file", "[file]"));
          }
        }
        tool.text(inner.join());
        results.add(tool);
      }
      // reasoningContent, cachePoint, guardContent, video: skipped
    }
  }

  private static String converseMedia(JsonNode media, String kind, String remote) {
    JsonNode source = media.get("source");
    if (isObject(source) && source.get("bytes") != null && source.get("bytes").isTextual()) {
      return marker(kind, source.get("bytes").asText());
    }
    return remote;
  }

  // ---- whole responses -----------------------------------------------------------------

  /** The reply of a complete (non-streamed, or Gemini's JSON-array stream) response, or null. */
  static Message reply(String api, JsonNode body) {
    if (body == null) {
      return null;
    }
    if (body.isArray()) {
      Stream stream = new Stream();
      for (JsonNode chunk : body) {
        stream.event(api, "", chunk);
      }
      return stream.reply(api);
    }
    if (!body.isObject()) {
      return null;
    }
    switch (api) {
      case LlmProviders.OPENAI_CHAT -> {
        JsonNode choices = body.get("choices");
        if (choices == null || !choices.isArray() || choices.size() == 0 || !isObject(choices.get(0).get("message"))) {
          return null;
        }
        return openaiMessage(choices.get(0).get("message"), "assistant");
      }
      case LlmProviders.COHERE_CHAT, LlmProviders.OLLAMA -> {
        JsonNode message = body.get("message");
        return isObject(message) ? openaiMessage(message, "assistant") : null;
      }
      case LlmProviders.OPENAI_RESPONSES -> {
        return responsesReply(body);
      }
      case LlmProviders.ANTHROPIC_MESSAGES -> {
        JsonNode content = body.get("content");
        if (content == null || !content.isArray()) {
          return null;
        }
        Message msg = new Message("assistant");
        Parts parts = new Parts();
        for (JsonNode block : content) {
          if (!isObject(block)) {
            continue;
          }
          String type = str(block.get("type"));
          if (type.equals("text")) {
            parts.add(str(block.get("text")));
          } else if (type.equals("tool_use")) {
            msg.toolCalls.add(new Tool(str(block.get("id")), str(block.get("name")), compact(block.get("input"))));
          }
        }
        return msg.text(parts.join());
      }
      case LlmProviders.GEMINI -> {
        Stream stream = new Stream();
        stream.event(api, "", body);
        return stream.reply(api);
      }
      case LlmProviders.BEDROCK_CONVERSE -> {
        JsonNode message = body.path("output").get("message");
        if (!isObject(message)) {
          return null;
        }
        Message msg = new Message("assistant");
        Parts parts = new Parts();
        converseBlocks(message.get("content"), msg, parts, null);
        return msg.text(parts.join());
      }
      default -> {
        return null;
      }
    }
  }

  private static Message responsesReply(JsonNode response) {
    JsonNode output = response.get("output");
    if (output == null || !output.isArray()) {
      return null;
    }
    Message msg = new Message("assistant");
    Parts parts = new Parts();
    boolean any = false;
    for (JsonNode item : output) {
      if (!isObject(item)) {
        continue;
      }
      String type = str(item.get("type"));
      if (type.equals("message")) {
        any = true;
        for (JsonNode part : list(item.get("content"))) {
          if (isObject(part) && str(part.get("type")).equals("output_text")) {
            parts.add(str(part.get("text")));
          }
        }
      } else if (type.equals("function_call")) {
        any = true;
        msg.toolCalls.add(new Tool(str(item.get("call_id")), str(item.get("name")), arguments(item.get("arguments"))));
      }
    }
    return any ? msg.text(parts.join()) : null;
  }

  // ---- streams -----------------------------------------------------------------------------

  /** A content block of an Anthropic or Converse stream, by its index. */
  private static final class Block {
    boolean tool;
    final StringBuilder text = new StringBuilder();
    String id = "";
    String name = "";
    JsonNode startInput;
  }

  /** The reply of a streamed response, accumulated event by event. */
  static final class Stream {
    private boolean seen;
    private final StringBuilder text = new StringBuilder();
    // OpenAI-style tool calls by their index.
    private final TreeMap<Integer, Tool> toolsByIndex = new TreeMap<>();
    private final TreeMap<Integer, StringBuilder> argsByIndex = new TreeMap<>();
    // Tool calls in order of arrival (Gemini, Ollama, Responses, Cohere).
    private final List<Tool> tools = new ArrayList<>();
    private final StringBuilder lastArgs = new StringBuilder();
    // Anthropic and Converse content blocks.
    private final TreeMap<Integer, Block> blocks = new TreeMap<>();
    private JsonNode completed;

    /** One event: an SSE data object, an NDJSON line, an event-stream payload or a JSON-array chunk. */
    void event(String api, String name, JsonNode data) {
      if (!isObject(data)) {
        return;
      }
      switch (api) {
        case LlmProviders.OPENAI_CHAT -> openaiChunk(data);
        case LlmProviders.OLLAMA -> ollamaChunk(data);
        case LlmProviders.COHERE_CHAT -> cohereEvent(data);
        case LlmProviders.OPENAI_RESPONSES -> responsesEvent(name, data);
        case LlmProviders.ANTHROPIC_MESSAGES -> anthropicEvent(data);
        case LlmProviders.GEMINI -> geminiChunk(data);
        case LlmProviders.BEDROCK_CONVERSE -> converseEvent(name, data);
        default -> {
          // no content
        }
      }
    }

    private void openaiChunk(JsonNode data) {
      for (JsonNode choice : list(data.get("choices"))) {
        if (!isObject(choice) || choice.path("index").asInt(0) != 0) {
          continue;
        }
        JsonNode delta = choice.get("delta");
        if (!isObject(delta)) {
          delta = choice.get("message");
        }
        if (!isObject(delta)) {
          continue;
        }
        seen = true;
        JsonNode content = delta.get("content");
        if (content != null && content.isTextual()) {
          text.append(content.asText());
        }
        for (JsonNode call : list(delta.get("tool_calls"))) {
          if (!isObject(call)) {
            continue;
          }
          int index = call.path("index").asInt(toolsByIndex.size());
          Tool tool = toolsByIndex.computeIfAbsent(index, i -> new Tool("", "", ""));
          StringBuilder args = argsByIndex.computeIfAbsent(index, i -> new StringBuilder());
          if (tool.id.isEmpty()) {
            tool.id = str(call.get("id"));
          }
          JsonNode fn = call.get("function");
          if (isObject(fn)) {
            if (tool.name.isEmpty()) {
              tool.name = str(fn.get("name"));
            }
            args.append(arguments(fn.get("arguments")));
          }
        }
      }
    }

    private void ollamaChunk(JsonNode data) {
      JsonNode message = data.get("message");
      if (!isObject(message)) {
        return;
      }
      seen = true;
      JsonNode content = message.get("content");
      if (content != null && content.isTextual()) {
        text.append(content.asText());
      }
      for (JsonNode call : list(message.get("tool_calls"))) {
        JsonNode fn = call.get("function");
        if (isObject(fn)) {
          tools.add(new Tool(str(call.get("id")), str(fn.get("name")), arguments(fn.get("arguments"))));
        }
      }
    }

    private void cohereEvent(JsonNode data) {
      JsonNode message = data.path("delta").path("message");
      switch (str(data.get("type"))) {
        case "content-delta" -> {
          seen = true;
          text.append(str(message.path("content").get("text")));
        }
        case "tool-call-start" -> {
          seen = true;
          JsonNode call = message.get("tool_calls");
          JsonNode fn = call == null ? null : call.get("function");
          tools.add(new Tool(str(call == null ? null : call.get("id")), str(fn == null ? null : fn.get("name")), ""));
          lastArgs.setLength(0);
          lastArgs.append(arguments(fn == null ? null : fn.get("arguments")));
          tools.get(tools.size() - 1).arguments = lastArgs.toString();
        }
        case "tool-call-delta" -> {
          if (!tools.isEmpty()) {
            lastArgs.append(arguments(message.path("tool_calls").path("function").get("arguments")));
            tools.get(tools.size() - 1).arguments = lastArgs.toString();
          }
        }
        default -> {
          // message-start, content-start, message-end, ...
        }
      }
    }

    private void responsesEvent(String name, JsonNode data) {
      String type = str(data.get("type"));
      if (type.isEmpty()) {
        type = name == null ? "" : name;
      }
      switch (type) {
        case "response.completed", "response.incomplete" -> {
          if (isObject(data.get("response"))) {
            completed = data.get("response");
            seen = true;
          }
        }
        case "response.output_text.delta" -> {
          seen = true;
          text.append(str(data.get("delta")));
        }
        case "response.output_item.done" -> {
          JsonNode item = data.get("item");
          if (isObject(item) && str(item.get("type")).equals("function_call")) {
            seen = true;
            tools.add(new Tool(str(item.get("call_id")), str(item.get("name")), arguments(item.get("arguments"))));
          }
        }
        default -> {
          // other response.* events
        }
      }
    }

    private void anthropicEvent(JsonNode data) {
      switch (str(data.get("type"))) {
        case "content_block_start" -> {
          JsonNode start = data.get("content_block");
          if (!isObject(start)) {
            return;
          }
          seen = true;
          Block block = blocks.computeIfAbsent(data.path("index").asInt(blocks.size()), i -> new Block());
          String type = str(start.get("type"));
          if (type.equals("tool_use")) {
            block.tool = true;
            block.id = str(start.get("id"));
            block.name = str(start.get("name"));
            block.startInput = start.get("input");
          } else if (type.equals("text")) {
            block.text.append(str(start.get("text")));
          } else {
            blocks.remove(data.path("index").asInt(-1)); // thinking and others are skipped
          }
        }
        case "content_block_delta" -> {
          JsonNode delta = data.get("delta");
          if (!isObject(delta)) {
            return;
          }
          String type = str(delta.get("type"));
          if (!type.equals("text_delta") && !type.equals("input_json_delta")) {
            return;
          }
          seen = true;
          Block block = blocks.computeIfAbsent(data.path("index").asInt(0), i -> new Block());
          if (type.equals("text_delta")) {
            block.text.append(str(delta.get("text")));
          } else {
            block.tool = true;
            block.text.append(str(delta.get("partial_json")));
          }
        }
        case "message_start" -> seen = true;
        default -> {
          // ping, content_block_stop, message_delta, message_stop
        }
      }
    }

    private void geminiChunk(JsonNode data) {
      JsonNode candidates = data.get("candidates");
      if (candidates == null || !candidates.isArray() || candidates.size() == 0) {
        return;
      }
      seen = true;
      JsonNode content = candidates.get(0).get("content");
      if (!isObject(content)) {
        return;
      }
      Message msg = new Message("assistant");
      Parts parts = new Parts();
      geminiParts(content.get("parts"), msg, parts, null);
      text.append(parts.join());
      tools.addAll(msg.toolCalls);
    }

    private void converseEvent(String name, JsonNode data) {
      String type = name == null ? "" : name;
      switch (type) {
        case "messageStart" -> seen = true;
        case "contentBlockStart" -> {
          JsonNode use = data.path("start").get("toolUse");
          if (isObject(use)) {
            seen = true;
            Block block = blocks.computeIfAbsent(data.path("contentBlockIndex").asInt(blocks.size()), i -> new Block());
            block.tool = true;
            block.id = str(use.get("toolUseId"));
            block.name = str(use.get("name"));
          }
        }
        case "contentBlockDelta" -> {
          JsonNode delta = data.get("delta");
          if (!isObject(delta)) {
            return;
          }
          int index = data.path("contentBlockIndex").asInt(0);
          if (delta.has("text")) {
            seen = true;
            blocks.computeIfAbsent(index, i -> new Block()).text.append(str(delta.get("text")));
          } else if (isObject(delta.get("toolUse"))) {
            seen = true;
            Block block = blocks.computeIfAbsent(index, i -> new Block());
            block.tool = true;
            block.text.append(arguments(delta.get("toolUse").get("input")));
          }
        }
        default -> {
          // contentBlockStop, messageStop, metadata
        }
      }
    }

    /** The accumulated reply, or null when the stream carried none. */
    Message reply(String api) {
      if (completed != null) {
        Message fromCompleted = responsesReply(completed);
        if (fromCompleted != null) {
          return fromCompleted;
        }
      }
      if (!seen) {
        return null;
      }
      Message msg = new Message("assistant");
      if (!blocks.isEmpty()) {
        Parts parts = new Parts();
        for (Block block : blocks.values()) {
          if (block.tool) {
            msg.toolCalls.add(new Tool(block.id, block.name, compactPartial(block.text.toString(), block.startInput)));
          } else {
            parts.add(block.text.toString());
          }
        }
        return msg.text(parts.join());
      }
      msg.text(text.toString());
      for (Map.Entry<Integer, Tool> entry : toolsByIndex.entrySet()) {
        Tool tool = entry.getValue();
        tool.arguments = argsByIndex.get(entry.getKey()).toString();
        msg.toolCalls.add(tool);
      }
      msg.toolCalls.addAll(tools);
      return msg;
    }
  }
}
