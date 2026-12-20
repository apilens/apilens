import { describe, expect, it } from "vitest";
import type { IncidentSummary, TimelineEntry } from "./identity";
import { actorText, alertObserved, alertSourceHref, alertSourceLabel, anonymousNudge, breakdownHref, breakdownServerCausedActions, curveShape, stripCells, suggestedOwner, BEFORE_LOGS_NOTE, evidenceLinks, evidenceTraceLog, logsKept, incidentDuration, autoResolveAt, incidentRef, timelineText } from "./incidents";

const entry = (over: Partial<TimelineEntry>): TimelineEntry => ({
  id: 1,
  at: "2026-12-01T09:00:00Z",
  kind: "opened",
  actor: { kind: "rule", user_id: null, label: "Checkout 5xx" },
  payload: {},
  ...over,
});

describe("incidents", () => {
  it("reads the number out of a route segment", () => {
    expect(incidentRef("42")).toBe(42);
    expect(incidentRef("INC-42")).toBeNull();
    expect(incidentRef("0")).toBeNull();
    expect(incidentRef("4.5")).toBeNull();
    expect(incidentRef(undefined)).toBeNull();
  });

  it("describes each timeline entry", () => {
    expect(timelineText(entry({ kind: "opened" }))).toBe("Incident opened");
    expect(timelineText(entry({ kind: "alert_joined", payload: { alert_id: "a", source: { kind: "rule", id: "r", name: "Checkout 5xx" } } }))).toBe("Alert joined: Checkout 5xx");
    expect(timelineText(entry({ kind: "alert_resolved", payload: { source: { name: "Checkout 5xx" } } }))).toBe("Alert resolved: Checkout 5xx");
    expect(timelineText(entry({ kind: "alert_joined", payload: {} }))).toBe("Alert joined");
    expect(timelineText(entry({ kind: "resolved" }))).toBe("Incident resolved");
    expect(timelineText(entry({ kind: "cause_changed", payload: { fingerprint: "bbbbbbbbbbbbbbbb", title: "429 Slow down", previous_fingerprint: "aaaaaaaaaaaaaaaa" } }))).toBe("Cause changed to 429 Slow down");
    expect(timelineText(entry({ kind: "notification_sent", payload: { channel_name: "#ops", notification: "opened" } }))).toBe("Notified #ops");
    expect(timelineText(entry({ kind: "notification_failed", payload: { channel_name: "#ops", error: "alerts: delivery failed: HTTP 502" } }))).toBe("Notification to #ops failed");
    expect(timelineText(entry({ kind: "not_notified", payload: { reason: "non_production", notification: "opened" } }))).toBe("Not notified: non-production");
  });

  it("describes what people did", () => {
    expect(timelineText(entry({ kind: "acknowledged" }))).toBe("Incident acknowledged");
    expect(timelineText(entry({ kind: "reopened" }))).toBe("Incident reopened");
    expect(timelineText(entry({ kind: "resolve_on_deploy" }))).toBe("Set to resolve when the next deploy lands");
    expect(timelineText(entry({ kind: "resolve_on_deploy_cancelled" }))).toBe("No longer set to resolve on the next deploy");
    expect(timelineText(entry({ kind: "resolved", payload: { release: "v2.31.1", commit: "abc123", firing_alerts: [] } }))).toBe("Resolved: v2.31.1 deployed");
    expect(timelineText(entry({ kind: "resolved", payload: { release: "", commit: "", firing_alerts: [{ alert_id: "a", name: "5xx" }] } }))).toBe("Resolved: a deploy landed with 1 alert still firing");
    expect(timelineText(entry({ kind: "quieted" }))).toBe("Muted until it gets worse");
    expect(timelineText(entry({ kind: "quiet_ended", payload: { severity: "high" } }))).toBe("Unmuted: severity rose to High");
    expect(timelineText(entry({ kind: "quiet_ended" }))).toBe("Unmuted");
    expect(timelineText(entry({ kind: "not_notified", payload: { reason: "quiet", notification: "resolved" } }))).toBe("Not notified: muted until it gets worse");
    expect(timelineText(entry({ kind: "assigned", payload: { assignee: { user_id: "u", label: "Grace" } } }))).toBe("Assigned to Grace");
    expect(timelineText(entry({ kind: "assigned", payload: { assignee: null } }))).toBe("Unassigned");
    expect(timelineText(entry({ kind: "commented", payload: { body: "rolling back" } }))).toBe("rolling back");
    expect(timelineText(entry({ kind: "title_edited", payload: { title: "Checkout is down" } }))).toBe("Title changed to Checkout is down");
    expect(timelineText(entry({ kind: "severity_changed", payload: { from: "medium", to: "high", by: "system" } }))).toBe("Severity raised from Medium to High");
    expect(timelineText(entry({ kind: "severity_changed", payload: { from: "high", to: "low", by: "user" } }))).toBe("Severity set from High to Low");
    expect(timelineText(entry({ kind: "severity_changed", payload: { from: "medium", to: "low", by: "system" } }))).toBe("Severity lowered from Medium to Low");
    expect(timelineText(entry({ kind: "link_added", payload: { url: "https://github.com/acme/shop/issues/1", title: "Fix the cart" } }))).toBe("Linked Fix the cart");
    expect(timelineText(entry({ kind: "link_added", payload: { url: "https://example.com/t", title: "" } }))).toBe("Linked https://example.com/t");
    expect(timelineText(entry({ kind: "link_removed", payload: { url: "https://example.com/t", title: "" } }))).toBe("Removed link https://example.com/t");
    expect(timelineText(entry({ kind: "origin_linked", payload: { direction: "origin", reference: "INC-12", app: "Payments" } }))).toBe("Linked to INC-12 (Payments) as its likely origin");
    expect(timelineText(entry({ kind: "origin_linked", payload: { direction: "affects", reference: "INC-3", app: "Chatty" } }))).toBe("INC-3 (Chatty) is affected by this Incident");
    expect(timelineText(entry({ kind: "resolved", payload: { firing_alerts: [{ alert_id: "a", name: "x" }] } }))).toBe("Incident resolved with 1 alert still firing");
  });

  it("names who did it", () => {
    expect(actorText(entry({}))).toBe("Rule: Checkout 5xx");
    expect(actorText(entry({ actor: { kind: "system", user_id: null, label: "" } }))).toBe("APILens");
    expect(actorText(entry({ actor: { kind: "user", user_id: "u", label: "Ada" } }))).toBe("Ada");
    expect(actorText(entry({ actor: { kind: "health_check", user_id: null, label: "shop.example.com/healthz" } }))).toBe("Health check: shop.example.com/healthz");
    expect(actorText(entry({ actor: { kind: "uptime", user_id: null, label: "No heartbeats" } }))).toBe("Uptime monitor: No heartbeats");
  });

  it("measures how long an incident lasted or has lasted so far", () => {
    const open = { started_at: "2026-12-01T09:00:00Z", resolved_at: null } as IncidentSummary;
    const done = { started_at: "2026-12-01T09:00:00Z", resolved_at: "2026-12-01T09:10:00Z" } as IncidentSummary;
    expect(incidentDuration(open, Date.parse("2026-12-01T09:05:00Z"))).toBe(300);
    expect(incidentDuration(done, Date.parse("2026-12-02T00:00:00Z"))).toBe(600);
    expect(incidentDuration(open, Date.parse("2026-12-01T08:00:00Z"))).toBe(0);
  });

  it("names each Alert's source kind and links to the rule, the check or the monitored app", () => {
    expect(alertSourceLabel("rule")).toBe("Alert rule");
    expect(alertSourceLabel("health_check")).toBe("Health check");
    expect(alertSourceLabel("uptime")).toBe("Uptime monitor");
    expect(alertSourceLabel("detector")).toBe("Detector");
    expect(alertSourceHref("shop", { kind: "detector", id: null, detector: "latency_regression", name: "Latency regression" })).toBeNull();
    expect(alertSourceHref("shop", { kind: "rule", id: "r 1", name: "x" })).toBe("/project/shop/incidents/rules/r%201");
    expect(alertSourceHref("shop", { kind: "health_check", id: "c1", name: "x" })).toBe("/project/shop/settings/health-checks");
    expect(alertSourceHref("shop", { kind: "uptime", id: "app-1", name: "x" })).toBe("/project/shop/apps/app-1");
    expect(alertSourceHref("shop", { kind: "rule", id: null, name: "x" })).toBeNull();
  });

  it("shows a latency Alert's p95 against its Baseline", () => {
    const alert = {
      id: "a1",
      source: { kind: "detector", id: null, detector: "latency_regression", name: "Latency regression" },
      scope: { app_id: null, environment: "production", endpoint: "GET /orders" },
      state: "triggered",
      value: 400.4,
      baseline: 120.2,
      started_at: "2026-12-01T09:00:00Z",
      ended_at: null,
    } as const;
    expect(alertObserved(alert)).toBe("p95 400 ms vs Baseline 120 ms");
    expect(alertObserved({ ...alert, source: { ...alert.source, detector: "error_burn" } })).toBeNull();
  });
});

describe("impact", () => {
  it("nudges to report Consumers when half the failures or more were anonymous", () => {
    expect(anonymousNudge({ requests: 10, failures: 6, share: 0.6 })).toBe("60% of the failures came from requests with no Consumer. Report Consumers from your SDK to see who was hurt.");
    expect(anonymousNudge({ requests: 10, failures: 5, share: 0.5 })).not.toBeNull();
    expect(anonymousNudge({ requests: 10, failures: 2, share: 0.2 })).toBeNull();
    expect(anonymousNudge({ requests: 0, failures: 0, share: 0 })).toBeNull();
  });
});

describe("breakdowns", () => {
  const message = { value: "ab", label: "Disk full", failures: 5, failure_share: 1, traffic_share: 0.1, lift: 10, highlighted: true, app_id: "a", fingerprint: "ab", status_code: 412 };
  it("offers confirm and reject for a 4xx message with no server-caused choice yet", () => {
    expect(breakdownServerCausedActions(message).map((a) => a.to)).toEqual(["confirmed", "rejected"]);
    expect(breakdownServerCausedActions({ ...message, server_caused: "confirmed" }).map((a) => a.to)).toEqual(["rejected"]);
  });
  it("offers nothing for a 5xx message or a value that is not a response message", () => {
    expect(breakdownServerCausedActions({ ...message, status_code: 500 })).toEqual([]);
    expect(breakdownServerCausedActions({ ...message, fingerprint: undefined, app_id: undefined })).toEqual([]);
  });
});

describe("evidence", () => {
  const started = Date.parse("2026-12-01T09:00:00Z");
  const incident = { environment: "production", started_at: "2026-12-01T09:00:00Z", resolved_at: "2026-12-01T09:40:00Z", apps: [{ id: "app-1", name: "Storefront" }] };
  const samples = [{ role: "worst" as const, request: { method: "POST", path: "/pay" } as never, trace: [] }];

  it("links to Explore, Errors, the endpoint and the app over the incident's window", () => {
    const links = evidenceLinks("shop", incident, { samples }, [{ id: "app-1", slug: "storefront" }], started + 3_600_000);
    expect(links.map((l) => l.label)).toEqual(["See the requests in Explore", "Open in Errors", "Endpoint POST /pay", "Open the app"]);
    const explore = new URL(links[0].href, "http://x");
    expect(explore.pathname).toBe("/project/shop/explore");
    expect(explore.searchParams.get("from")).toBe("2026-12-01T09:00:00Z");
    expect(explore.searchParams.get("to")).toBe("2026-12-01T09:40:00Z");
    expect(explore.searchParams.get("env")).toBe("production");
    expect(links[2].href).toContain("path=%2Fpay");
    expect(links[3].href).toBe("/project/shop/apps/storefront");
  });

  it("leaves out the endpoint without a worst sample and the app when it is not the project's", () => {
    const links = evidenceLinks("shop", { ...incident, apps: [] }, { samples: [] }, [], started + 3_600_000);
    expect(links.map((l) => l.label)).toEqual(["See the requests in Explore", "Open in Errors"]);
  });

  it("draws the curve and the Alert bands that overlap its window", () => {
    const w = {
      from: "2026-12-01T09:00:00Z",
      to: "2026-12-01T09:10:00Z",
      points: [
        { t: "2026-12-01T09:00:00Z", requests: 10, failures: 0, p95_ms: 5 },
        { t: "2026-12-01T09:05:00Z", requests: 20, failures: 10, p95_ms: 5 },
      ],
    };
    const shape = curveShape(w, [{ alert_id: "a", name: "5xx", start: "2026-12-01T09:05:00Z", end: null }, { alert_id: "b", name: "old", start: "2026-12-01T07:00:00Z", end: "2026-12-01T07:10:00Z" }], 100, 40);
    expect(shape.max).toBe(20);
    expect(shape.requests).toBe("0.0,20.0 50.0,0.0");
    expect(shape.failures).toBe("0.0,40.0 50.0,20.0");
    expect(shape.bands).toEqual([{ x: 50, width: 50, alertId: "a", name: "5xx" }]);
  });

  it("knows which bundles kept Application logs", () => {
    expect(logsKept(2)).toBe(false);
    expect(logsKept(3)).toBe(true);
    expect(BEFORE_LOGS_NOTE).toBe("Captured before Application logs were kept");
  });

  it("reads a kept log as a trace log for the timeline", () => {
    const log = { timestamp: "2026-12-01T09:00:00Z", level: "WARNING", severity_number: 13, logger_name: "pay", message: "retrying", attributes: { attempt: "2" }, trace_id: "t", span_id: "s", request_span_id: "r" };
    expect(evidenceTraceLog(log)).toEqual({ timestamp: "2026-12-01T09:00:00Z", level: "WARNING", message: "retrying", logger_name: "pay", span_id: "s", payload: "", attributes: { attempt: "2" } });
  });
});

describe("breakdown links", () => {
  const incident = { environment: "production", started_at: "2026-12-01T09:00:00Z", resolved_at: "2026-12-01T09:40:00Z", apps: [{ id: "app-1", name: "Storefront" }] };
  const now = Date.parse("2026-12-01T10:00:00Z");
  const params = (href: string | null) => new URL(href ?? "", "http://x").searchParams;

  it("opens Explore over the window with the endpoint, status, consumer or group", () => {
    const endpoint = params(breakdownHref("shop", incident, "endpoint", "POST /v1/orders/{id}", now));
    expect([endpoint.get("method"), endpoint.get("path"), endpoint.get("env"), endpoint.get("app")]).toEqual(["POST", "/v1/orders/{id}", "production", "app-1"]);
    expect([endpoint.get("from"), endpoint.get("to")]).toEqual(["2026-12-01T09:00:00Z", "2026-12-01T09:40:00Z"]);
    expect(params(breakdownHref("shop", incident, "status", "503", now)).get("status")).toBe("503");
    expect(params(breakdownHref("shop", incident, "consumer", "c-1", now)).get("consumer_id")).toBe("c-1");
    expect(params(breakdownHref("shop", incident, "group", "mobile", now)).get("consumer_group")).toBe("mobile");
  });

  it("links nothing Explore cannot filter on", () => {
    for (const d of ["message", "release", "instance"] as const) expect(breakdownHref("shop", incident, d, "x", now)).toBeNull();
    expect(breakdownHref("shop", incident, "status", "5xx", now)).toBeNull();
  });
});

describe("minute strip", () => {
  const point = (minute: number, requests: number, failures: number) => ({ t: new Date(Date.UTC(2026, 11, 1, 9, minute)).toISOString(), requests, failures, p95_ms: 0 });

  it("shades a minute by the share of its requests that failed", () => {
    const cells = stripCells([point(0, 0, 0), point(1, 200, 1), point(2, 100, 3), point(3, 100, 10), point(4, 100, 50)]);
    expect(cells.map((c) => c.level)).toEqual(["none", "ok", "low", "mid", "high"]);
  });

  it("sums a long curve into wider cells", () => {
    const cells = stripCells(Array.from({ length: 180 }, (_, i) => point(i, 10, 1)));
    expect(cells).toHaveLength(90);
    expect(cells[0]).toMatchObject({ requests: 20, failures: 2, rate: 0.1 });
  });
});

describe("suggested owner", () => {
  const commit = (author: string, sha: string) => ({ sha, message: "Reserve stock", author, time: "2026-12-19T13:58:00Z", file: "store.go" }) as never;
  const evidence = (commits: unknown[], state = "found") => ({ diagnosis: { code: { suspects: { state, commits, partial: false, checked: 1, total: 1, untrusted: true } } } }) as never;
  const members = [{ user_id: "u1", name: "Priya Nair" }, { user_id: "u2", name: "Tomás Ruiz" }];

  it("suggests the member who wrote a suspect commit, matching the name in any case", () => {
    const s = suggestedOwner(evidence([commit("bot", "a1"), commit("tomás ruiz ", "b2")]), members);
    expect(s?.member.user_id).toBe("u2");
    expect((s?.commit as { sha: string }).sha).toBe("b2");
  });

  it("suggests no one without found suspects or a matching member", () => {
    expect(suggestedOwner(evidence([commit("Tomás Ruiz", "b2")], "pending"), members)).toBeNull();
    expect(suggestedOwner(evidence([commit("Someone Else", "c3")]), members)).toBeNull();
    expect(suggestedOwner(null, members)).toBeNull();
  });
});

describe("autoResolveAt", () => {
  it("is ten minutes after the last Alert cleared", () => {
    expect(autoResolveAt({ state: "open", clear_since: "2026-12-19T13:58:00Z" })).toBe(Date.parse("2026-12-19T14:08:00Z"));
  });
  it("is null while an Alert fires and once resolved", () => {
    expect(autoResolveAt({ state: "open", clear_since: null })).toBeNull();
    expect(autoResolveAt({ state: "resolved", clear_since: "2026-12-19T13:58:00Z" })).toBeNull();
  });
});
