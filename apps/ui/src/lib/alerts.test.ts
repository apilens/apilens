import { describe, expect, it } from "vitest";
import {
  alertError,
  badgeText,
  checkChannelDraft,
  checkRuleDraft,
  conditionText,
  currentText,
  eventDuration,
  filterParts,
  formatMetric,
  formatSpan,
  incidentCount,
  incidentHref,
  incidentsHref,
  isCron,
  isHookUrl,
  isAiMetric,
  isDependencyMetric,
  isResourceMetric,
  METRICS,
  metricGroup,
  newChannelDraft,
  newRuleDraft,
  ruleDraftOf,
  ruleSummary,
  scheduleText,
  splitAddresses,
  testError,
  thresholdUnit,
  triggeredText,
  unnotifiedText,
  withMetric,
} from "./alerts";
import type { AlertRule } from "./identity";

const RULE: AlertRule = {
  id: "r1",
  app_id: "app1",
  environment: "production",
  name: "Checkout errors",
  description: "",
  metric: "error_rate",
  condition: "gt",
  threshold: 0.025,
  window_s: 300,
  every_s: 60,
  cron: null,
  notify_after_s: 120,
  resolve_after_s: 600,
  filters: { endpoint: "POST /checkout" },
  channel_ids: ["c1"],
  enabled: true,
  created_by: null,
  created_at: "2026-11-01T00:00:00Z",
  updated_at: "2026-11-01T00:00:00Z",
};

describe("incidents", () => {
  it("shows the open count as the badge", () => {
    expect(badgeText(0)).toBe("");
    expect(badgeText(3)).toBe("3");
    expect(badgeText(250)).toBe("99+");
  });

  it("links to the list and to an incident by its number", () => {
    expect(incidentsHref("shop")).toBe("/project/shop/incidents");
    expect(incidentHref("shop", 42)).toBe("/project/shop/incidents/42");
  });

  it("formats spans and durations", () => {
    expect(formatSpan(45)).toBe("45 s");
    expect(formatSpan(300)).toBe("5 min");
    expect(formatSpan(3600)).toBe("1 h");
    expect(formatSpan(12_000)).toBe("3 h 20 min");
    expect(formatSpan(2 * 86_400 + 4 * 3600)).toBe("2 d 4 h");
    const now = Date.parse("2026-11-05T10:12:00Z");
    expect(eventDuration({ started_at: "2026-11-05T10:00:00Z", ended_at: null }, now)).toBe("12 min");
    expect(eventDuration({ started_at: "2026-11-05T09:00:00Z", ended_at: "2026-11-05T09:08:00Z" }, now)).toBe("8 min");
  });
});

describe("metrics", () => {
  it("formats each metric in its unit", () => {
    expect(formatMetric("error_rate", 0.034)).toBe("3.4%");
    expect(formatMetric("error_rate", 0.0025)).toBe("0.25%");
    expect(formatMetric("p95", 412.4)).toBe("412 ms");
    expect(formatMetric("p95", 1520)).toBe("1.52 s");
    expect(formatMetric("apdex", 0.8)).toBe("0.80");
    expect(formatMetric("traffic", 12045)).toBe("12,045");
    expect(formatMetric("traffic", null)).toBe("–");
    expect(formatMetric("server_error_rate", 0.034)).toBe("3.4%");
    expect(formatMetric("client_error_rate", 0.0025)).toBe("0.25%");
    expect(formatMetric("server_errors", 1204)).toBe("1,204");
    expect(formatMetric("client_errors", 7)).toBe("7");
  });

  it("lists server and client errors apart from the combined metrics", () => {
    const label = (v: string) => METRICS.find((m) => m.value === v)?.label;
    expect(label("errors")).toBe("Errors (4xx + 5xx)");
    expect(label("error_rate")).toBe("Error rate (4xx + 5xx)");
    expect(label("server_errors")).toBe("Server errors (5xx)");
    expect(label("server_error_rate")).toBe("Server error rate (5xx)");
    expect(label("client_errors")).toBe("Client errors (4xx)");
    expect(label("client_error_rate")).toBe("Client error rate (4xx)");
    expect(thresholdUnit("server_error_rate")).toBe("%");
    expect(thresholdUnit("client_errors")).toBe("errors");
    expect(thresholdUnit("traffic")).toBe("requests");
    expect(thresholdUnit("unique_consumers")).toBe("consumers");
  });

  it("checks rate thresholds of the split metrics in percent", () => {
    const ok = checkRuleDraft({ ...newRuleDraft("app1", "production"), name: "5xx", metric: "server_error_rate", threshold: "1" });
    expect(ok.ok && ok.body.threshold).toBe(0.01);
    expect(checkRuleDraft({ ...newRuleDraft("app1", "production"), name: "4xx", metric: "client_error_rate", threshold: "150" }).ok).toBe(false);
  });

  it("labels and formats the resource metrics (#1135)", () => {
    const label = (v: string) => METRICS.find((m) => m.value === v)?.label;
    expect(label("cpu_pct_of_limit")).toBe("CPU (% of limit)");
    expect(label("memory_pct_of_limit")).toBe("Memory (% of limit)");
    expect(label("cpu_throttled_ratio")).toBe("CPU throttling");
    expect(label("event_loop_p99_ms")).toBe("Event-loop delay p99");
    expect(label("gc_pause_pct")).toBe("GC pause time");
    expect(label("oom_kills")).toBe("OOM kills");
    expect(label("restarts")).toBe("Restarts");
    expect(formatMetric("cpu_pct_of_limit", 92.34)).toBe("92.3%");
    expect(formatMetric("memory_pct_of_limit", 80)).toBe("80.0%");
    expect(formatMetric("cpu_throttled_ratio", 0.25)).toBe("25.0%");
    expect(formatMetric("event_loop_p99_ms", 180.4)).toBe("180 ms");
    expect(formatMetric("oom_kills", 2)).toBe("2");
    expect(thresholdUnit("gc_pause_pct")).toBe("%");
    expect(thresholdUnit("cpu_throttled_ratio")).toBe("%");
    expect(thresholdUnit("event_loop_p99_ms")).toBe("ms");
    expect(thresholdUnit("oom_kills")).toBe("OOM kills");
    expect(thresholdUnit("restarts")).toBe("restarts");
    expect(isResourceMetric("restarts")).toBe(true);
    expect(isResourceMetric("p95")).toBe(false);
  });

  it("checks resource thresholds and drops their filters", () => {
    const base = { ...newRuleDraft("app1", "production"), name: "cpu", endpoint: "GET /a", consumer: "alice" };
    const cpu = checkRuleDraft({ ...base, metric: "cpu_pct_of_limit", threshold: "90" });
    expect(cpu.ok && cpu.body.threshold).toBe(90);
    expect(cpu.ok && cpu.body.filters).toEqual({});
    const throttled = checkRuleDraft({ ...base, metric: "cpu_throttled_ratio", threshold: "25" });
    expect(throttled.ok && throttled.body.threshold).toBe(0.25);
    expect(checkRuleDraft({ ...base, metric: "memory_pct_of_limit", threshold: "120" }).ok).toBe(false);
    const p95 = checkRuleDraft({ ...base, metric: "p95", threshold: "800" });
    expect(p95.ok && p95.body.filters).toEqual({ consumer: "alice", endpoint: "GET /a" });
  });

  it("labels, formats and checks the AI metrics (P9.3), which keep their filters", () => {
    const label = (v: string) => METRICS.find((m) => m.value === v)?.label;
    expect(label("ai_spend_usd")).toBe("AI spend");
    expect(label("ai_calls_per_request")).toBe("AI calls per request");
    expect(label("ai_error_rate")).toBe("AI error rate");
    expect(label("ai_ttft_p95")).toBe("AI time to first token p95");
    expect(formatMetric("ai_spend_usd", 1234.5)).toBe("$1,234.50");
    expect(formatMetric("ai_calls_per_request", 501)).toBe("501");
    expect(formatMetric("ai_error_rate", 0.125)).toBe("12.5%");
    expect(formatMetric("ai_ttft_p95", 1840)).toBe("1.84 s");
    expect(thresholdUnit("ai_spend_usd")).toBe("USD");
    expect(thresholdUnit("ai_calls_per_request")).toBe("calls");
    expect(thresholdUnit("ai_error_rate")).toBe("%");
    expect(thresholdUnit("ai_ttft_p95")).toBe("ms");
    expect(isAiMetric("ai_spend_usd") && !isResourceMetric("ai_spend_usd")).toBe(true);
    expect(isAiMetric("p95")).toBe(false);
    expect(metricGroup("ai_error_rate")).toBe("AI calls");
    expect(metricGroup("restarts")).toBe("Runtime resources");
    expect(metricGroup("traffic")).toBe("Requests");
    expect(conditionText("ai_spend_usd", "gt", 50)).toBe("> $50.00");

    const base = { ...newRuleDraft("app1", "production"), name: "ai", endpoint: "POST /agent", consumer: "acme" };
    const spend = checkRuleDraft({ ...withMetric(base, "ai_spend_usd", false) });
    expect(spend.ok && spend.body.threshold).toBe(50);
    expect(spend.ok && spend.body.filters).toEqual({ consumer: "acme", endpoint: "POST /agent" });
    const rate = checkRuleDraft({ ...base, metric: "ai_error_rate", threshold: "5" });
    expect(rate.ok && rate.body.threshold).toBe(0.05);
    expect(checkRuleDraft({ ...base, metric: "ai_error_rate", threshold: "150" }).ok).toBe(false);
    const loop = checkRuleDraft({ ...base, metric: "ai_calls_per_request", threshold: "100" });
    expect(loop.ok && loop.body.threshold).toBe(100);
  });

  it("labels, formats and checks the dependency metrics (ADR 0012, P10.1), which keep their filters", () => {
    const label = (v: string) => METRICS.find((m) => m.value === v)?.label;
    expect(label("dependency_p95")).toBe("Dependency time per request p95");
    expect(label("dependency_error_rate")).toBe("Dependency error rate");
    expect(label("db_time_per_request")).toBe("DB time per request");
    expect(formatMetric("dependency_p95", 412.4)).toBe("412 ms");
    expect(formatMetric("dependency_p95", 1840)).toBe("1.84 s");
    expect(formatMetric("dependency_error_rate", 0.125)).toBe("12.5%");
    expect(formatMetric("db_time_per_request", 41.6)).toBe("42 ms");
    expect(formatMetric("db_time_per_request", 0)).toBe("0 ms");
    // No data (no request carried a dependency summary) is never shown as 0.
    expect(formatMetric("db_time_per_request", null)).toBe("–");
    expect(formatMetric("dependency_error_rate", null)).toBe("–");
    expect(thresholdUnit("dependency_p95")).toBe("ms");
    expect(thresholdUnit("dependency_error_rate")).toBe("%");
    expect(thresholdUnit("db_time_per_request")).toBe("ms");
    for (const m of ["dependency_p95", "dependency_error_rate", "db_time_per_request"] as const) {
      expect(isDependencyMetric(m) && !isAiMetric(m) && !isResourceMetric(m)).toBe(true);
      expect(metricGroup(m)).toBe("Dependencies");
    }
    expect(isDependencyMetric("p95")).toBe(false);
    expect(isDependencyMetric("ai_error_rate")).toBe(false);
    expect(metricGroup("p95")).toBe("Requests");
    expect(metricGroup("ai_ttft_p95")).toBe("AI calls");
    expect(conditionText("db_time_per_request", "gt", 200)).toBe("> 200 ms");
    expect(conditionText("dependency_error_rate", "gt", 0.05)).toBe("> 5.0%");

    const base = { ...newRuleDraft("app1", "production"), name: "deps", endpoint: "GET /orders/{id}", consumer: "acme" };
    const db = checkRuleDraft({ ...withMetric(base, "db_time_per_request", false) });
    expect(db.ok && db.body.threshold).toBe(200);
    expect(db.ok && db.body.filters).toEqual({ consumer: "acme", endpoint: "GET /orders/{id}" });
    const rate = checkRuleDraft({ ...base, metric: "dependency_error_rate", threshold: "5" });
    expect(rate.ok && rate.body.threshold).toBe(0.05);
    expect(checkRuleDraft({ ...base, metric: "dependency_error_rate", threshold: "150" }).ok).toBe(false);
    const p95 = checkRuleDraft({ ...withMetric(base, "dependency_p95", false) });
    expect(p95.ok && p95.body.threshold).toBe(500);
  });

  it("summarizes rules", () => {
    expect(conditionText("error_rate", "gt", 0.02)).toBe("> 2.0%");
    expect(conditionText("apdex", "lt", 0.85)).toBe("< 0.85");
    expect(ruleSummary(RULE)).toBe("Error rate (4xx + 5xx) > 2.5% over 5 min");
    expect(scheduleText(RULE)).toBe("every 1 min");
    expect(scheduleText({ every_s: null, cron: "*/5 * * * *" })).toBe("cron */5 * * * * (UTC)");
  });
});

describe("rule form", () => {
  it("round-trips a saved rule", () => {
    const d = ruleDraftOf(RULE);
    expect(d.threshold).toBe("2.5");
    expect(d.window_min).toBe("5");
    expect(d.notify_after_min).toBe("2");
    const checked = checkRuleDraft(d);
    expect(checked.ok).toBe(true);
    if (!checked.ok) return;
    expect(checked.body).toEqual({
      environment: "production",
      name: "Checkout errors",
      description: "",
      metric: "error_rate",
      condition: "gt",
      threshold: 0.025,
      window_s: 300,
      every_s: 60,
      notify_after_s: 120,
      resolve_after_s: 600,
      filters: { endpoint: "POST /checkout" },
      channel_ids: ["c1"],
      enabled: true,
    });
  });

  it("sends cron instead of every_s", () => {
    const checked = checkRuleDraft({ ...newRuleDraft("app1", "production"), name: "Nightly", schedule: "cron", cron: "0 3 * * *" });
    expect(checked.ok && checked.body.cron).toBe("0 3 * * *");
    expect(checked.ok && "every_s" in checked.body).toBe(false);
  });

  it("flags every invalid field", () => {
    const checked = checkRuleDraft({
      ...newRuleDraft(),
      name: " ",
      threshold: "150",
      window_min: "0",
      every_min: "1.5",
      notify_after_min: "-1",
      resolve_after_min: "2000",
      endpoint: "orders",
    });
    expect(checked.ok).toBe(false);
    if (checked.ok) return;
    expect(Object.keys(checked.errors).sort()).toEqual(
      ["app_id", "endpoint", "environment", "every_min", "name", "notify_after_min", "resolve_after_min", "threshold", "window_min"].sort(),
    );
    expect(checked.errors.threshold).toBe("Enter a percentage from 0 to 100.");
  });

  it("sends the SDK consumer group by name, trimmed", () => {
    const d = { ...ruleDraftOf({ ...RULE, filters: { endpoint: "POST /checkout", group: "Acme Corp" } }) };
    expect(d.group).toBe("Acme Corp");
    const checked = checkRuleDraft({ ...d, group: "  Not seen yet " });
    expect(checked.ok && checked.body.filters).toEqual({ endpoint: "POST /checkout", group: "Not seen yet" });
    const blank = checkRuleDraft({ ...d, group: "   " });
    expect(blank.ok && blank.body.filters).toEqual({ endpoint: "POST /checkout" });
    const long = checkRuleDraft({ ...d, group: "g".repeat(257) });
    expect(!long.ok && long.errors.group).toBe("Use a group name of at most 256 characters.");
  });

  it("labels a rule's filters", () => {
    expect(filterParts(RULE)).toEqual(["POST /checkout"]);
    expect(filterParts({ filters: { consumer: "alice", group: "Acme Corp", endpoint: "GET /a" } })).toEqual(["GET /a", "consumer alice", "group Acme Corp"]);
    expect(filterParts({ filters: {} })).toEqual([]);
  });

  it("bounds apdex to 0..1", () => {
    const checked = checkRuleDraft({ ...newRuleDraft("a", "production"), name: "Apdex", metric: "apdex", threshold: "2" });
    expect(!checked.ok && checked.errors.threshold).toBe("Apdex runs from 0 to 1.");
  });

  it("checks cron", () => {
    expect(isCron("*/5 * * * *")).toBe(true);
    expect(isCron("@hourly")).toBe(true);
    expect(isCron("@sometimes")).toBe(false);
    expect(isCron("* * *")).toBe(false);
  });
});

describe("channel form", () => {
  it("builds each config", () => {
    expect(checkChannelDraft({ ...newChannelDraft("email"), name: "On-call", addresses: "a@example.com, b@example.com" })).toEqual({
      ok: true,
      name: "On-call",
      config: { addresses: ["a@example.com", "b@example.com"] },
    });
    expect(checkChannelDraft({ ...newChannelDraft("slack"), name: "#ops", webhook_url: "https://hooks.slack.example/T1" })).toEqual({
      ok: true,
      name: "#ops",
      config: { webhook_url: "https://hooks.slack.example/T1" },
    });
    expect(checkChannelDraft({ ...newChannelDraft("webhook"), name: "PD", url: "https://hooks.example.com/x", secret: "0123456789abcdef" })).toEqual({
      ok: true,
      name: "PD",
      config: { url: "https://hooks.example.com/x", secret: "0123456789abcdef" },
    });
  });

  it("refuses bad configs", () => {
    const bad = checkChannelDraft({ ...newChannelDraft("webhook"), name: "", url: "http://hooks.example.com", secret: "short" });
    expect(bad.ok).toBe(false);
    if (bad.ok) return;
    expect(Object.keys(bad.errors).sort()).toEqual(["name", "secret", "url"]);
    const email = checkChannelDraft({ ...newChannelDraft("email"), name: "x", addresses: "nope" });
    expect(!email.ok && email.errors.addresses).toBe("Check nope: it is not an email address.");
  });

  it("keeps the saved config on an edit with blank config fields", () => {
    expect(checkChannelDraft({ ...newChannelDraft("slack"), name: "Renamed" }, true)).toEqual({ ok: true, name: "Renamed" });
    expect(checkChannelDraft({ ...newChannelDraft("slack"), name: "Renamed" }, false).ok).toBe(false);
  });

  it("checks webhook URLs and splits addresses", () => {
    expect(isHookUrl("https://example.com/hook")).toBe(true);
    expect(isHookUrl("https://user:pw@example.com/hook")).toBe(false);
    expect(isHookUrl("https://example.com/hook#x")).toBe(false);
    expect(isHookUrl("not a url")).toBe(false);
    expect(splitAddresses("a@example.com;b@example.com\nc@example.com")).toHaveLength(3);
  });
});

describe("incident copy", () => {
  const now = Date.parse("2026-11-05T10:12:00Z");

  it("counts a list for screen readers", () => {
    expect(incidentCount(1)).toBe("1 incident");
    expect(incidentCount(4)).toBe("4 incidents");
    expect(incidentCount(0)).toBe("0 incidents");
  });

  it("says which value triggered, apart from the value now", () => {
    expect(triggeredText("traffic", 28)).toBe("Triggered at 28");
    expect(triggeredText("error_rate", 0.034)).toBe("Triggered at 3.4%");
    const state = { status: "triggered" as const, since: "2026-11-05T10:00:00Z", evaluated_at: "2026-11-05T10:11:20Z", value: 20, breached: true };
    expect(currentText({ metric: "traffic", state }, now)).toBe("Now 20 · checked 40s ago");
    expect(currentText({ metric: "traffic", state: { ...state, evaluated_at: "" } }, now)).toBe("Now 20");
    expect(currentText({ metric: "traffic", state: undefined }, now)).toBe("Not evaluated yet");
  });

  it("says whether anyone was notified", () => {
    expect(unnotifiedText({ ended_at: null, notified_at: "2026-11-05T10:01:00Z" }, false)).toBeNull();
    expect(unnotifiedText({ ended_at: null, notified_at: null }, false)).toBe("Not yet");
    expect(unnotifiedText({ ended_at: "2026-11-05T10:05:00Z", notified_at: null }, false)).toBe("No notification sent");
    expect(unnotifiedText({ ended_at: null, notified_at: null }, true)).toBe("No channel, nobody notified");
  });
});

describe("copy", () => {
  it("maps error codes to sentences", () => {
    expect(alertError("forbidden")).toBe("Only project admins can change alerts. Ask a project admin.");
    expect(alertError("conflict", "channel")).toBe("This project already has a channel with that name.");
    expect(testError(502, "unavailable", "the channel did not accept the test notification: alerts: delivery failed: HTTP 404")).toBe(
      "The channel didn’t accept the test notification (HTTP 404). Check its settings.",
    );
    expect(testError(503, "unavailable")).toBe("We couldn’t reach APILens. Check your connection and try again.");
  });
});

describe("log metrics", () => {
  it("are grouped as Logs, start a new rule from a link, and default to any error log", async () => {
    const { metricGroup, startMetric, newRuleHref, METRICS } = await import("./alerts");
    expect(metricGroup("log_errors")).toBe("Logs");
    expect(startMetric("log_errors")).toBe("log_errors");
    expect(startMetric(["nope"])).toBeNull();
    expect(newRuleHref("shop", "log_errors")).toBe("/project/shop/incidents/rules/new?metric=log_errors");
    expect(METRICS.find((m) => m.value === "log_errors")).toMatchObject({ defaultCondition: "gt", defaultThreshold: 0, unit: "count" });
  });
});
