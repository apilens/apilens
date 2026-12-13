import { describe, expect, it } from "vitest";
import { ISSUE_SOURCE_LABEL, callsText, detectorLabel, environmentsText, findingsBySpan, issueActions, issueHistory, issueHref, issueKind, issuesHref, parseIssuesQuery, serverCausedActions, serverCausedLabel, traceSpanHref } from "./issues";

describe("parseIssuesQuery", () => {
  it("defaults to the last 7 days, newest first", () => {
    expect(parseIssuesQuery({})).toEqual({ range: "7d", env: "", status: "", source: "", sort: "last_seen" });
  });

  it("reads what the URL names and ignores what it does not know", () => {
    expect(parseIssuesQuery({ range: "30d", env: "staging", status: "resolved", sort: "occurrences" })).toEqual({
      range: "30d",
      env: "staging",
      status: "resolved",
      source: "",
      sort: "occurrences",
    });
    expect(parseIssuesQuery({ source: "response" }).source).toBe("response");
    expect(parseIssuesQuery({ source: "logs" }).source).toBe("");
    expect(parseIssuesQuery({ range: "2y", status: "open", sort: "x" })).toEqual({ range: "7d", env: "", status: "", source: "", sort: "last_seen" });
  });
});

describe("hrefs", () => {
  const q = parseIssuesQuery({ env: "staging" });

  it("keeps the list's state and drops the defaults", () => {
    expect(issuesHref("shop", q)).toBe("/project/shop/errors?env=staging");
    expect(issuesHref("shop", q, { range: "24h", status: "unresolved" })).toBe("/project/shop/errors?range=24h&env=staging&status=unresolved");
    expect(issuesHref("shop", parseIssuesQuery({}))).toBe("/project/shop/errors");
  });

  it("opens an issue with the list's range and environment", () => {
    expect(issueHref("shop", "abc", q)).toBe("/project/shop/errors/abc?env=staging");
  });
});

describe("environmentsText", () => {
  it("lists the lifetime counts", () => {
    const e = (name: string, occurrences: number) => ({ name, occurrences, range_occurrences: 0, first_seen: "", last_seen: "" });
    expect(environmentsText([e("production", 1200), e("staging", 3)])).toBe("production 1,200 · staging 3");
  });
});

describe("issueActions", () => {
  it("offers what each status can move to", () => {
    expect(issueActions("unresolved")).toEqual([{ label: "Resolve", to: "resolved" }, { label: "Archive", to: "ignored" }]);
    expect(issueActions("resolved")).toEqual([{ label: "Unresolve", to: "unresolved" }, { label: "Archive", to: "ignored" }]);
    expect(issueActions("ignored")).toEqual([{ label: "Unarchive", to: "unresolved" }]);
  });
});

describe("issueHistory", () => {
  it("names who resolved or ignored an Issue and when", () => {
    expect(issueHistory({ status: "resolved", resolved_at: "2026-12-03T10:00:00Z", resolved_by: "Ed Editor" })).toEqual({ who: "Ed Editor", at: "2026-12-03T10:00:00Z" });
    expect(issueHistory({ status: "ignored", ignored_at: "2026-12-03T11:00:00Z", ignored_by: "Ada Admin" })).toEqual({ who: "Ada Admin", at: "2026-12-03T11:00:00Z" });
  });
  it("says the system resolved an auto-resolved Issue", () => {
    expect(issueHistory({ status: "resolved", resolved_at: "2026-12-03T10:00:00Z", resolved_by: "system" })?.who).toContain("the system");
  });
  it("has none for an unresolved Issue", () => {
    expect(issueHistory({ status: "unresolved" })).toBeNull();
  });
});

describe("issuesHref source", () => {
  it("keeps the source filter in the URL", () => {
    expect(issuesHref("shop", parseIssuesQuery({}), { source: "response" })).toBe("/project/shop/errors?source=response");
  });
});

describe("serverCausedActions", () => {
  const issue = (server_caused?: "suggested" | "confirmed" | "rejected", status_code = 412, source: "exception" | "response" = "response") => ({ source, status_code, server_caused });
  it("offers confirm and reject for a suggested 4xx response Issue", () => {
    expect(serverCausedActions(issue("suggested"))).toEqual([{ label: "Confirm server-caused", to: "confirmed" }, { label: "Reject server-caused", to: "rejected" }]);
  });
  it("offers only the opposite choice once a person chose", () => {
    expect(serverCausedActions(issue("confirmed"))).toEqual([{ label: "Reject server-caused", to: "rejected" }]);
    expect(serverCausedActions(issue("rejected"))).toEqual([{ label: "Confirm server-caused", to: "confirmed" }]);
  });
  it("offers nothing for 5xx responses and exceptions", () => {
    expect(serverCausedActions(issue(undefined, 500))).toEqual([]);
    expect(serverCausedActions(issue(undefined, 0, "exception"))).toEqual([]);
  });
});

describe("serverCausedLabel", () => {
  it("names each state", () => {
    expect(serverCausedLabel("suggested")).toBe("Server-caused (suggested)");
    expect(serverCausedLabel("confirmed")).toBe("Server-caused");
    expect(serverCausedLabel("rejected")).toBe("Client error");
  });
});

describe("performance issues", () => {
  it("takes performance as a source filter", () => {
    expect(parseIssuesQuery({ source: "performance" }).source).toBe("performance");
    expect(issuesHref("shop", parseIssuesQuery({}), { source: "performance" })).toBe("/project/shop/errors?source=performance");
    expect(ISSUE_SOURCE_LABEL.performance).toBe("Performance");
  });
  it("labels each detector", () => {
    expect(detectorLabel("n_plus_one_query")).toBe("N+1 query");
    expect(detectorLabel("slow_query")).toBe("Slow query");
    expect(detectorLabel("repeated_http_call")).toBe("Repeated outbound call");
    expect(detectorLabel("something_new")).toBe("Performance issue");
    expect(detectorLabel(undefined)).toBe("Performance issue");
  });
  it("names an Issue's kind", () => {
    expect(issueKind({ source: "exception", status_code: 0 })).toBe("Exception");
    expect(issueKind({ source: "response", status_code: 412 })).toBe("Error response 412");
    expect(issueKind({ source: "response", status_code: 0 })).toBe("Error response");
    expect(issueKind({ source: "performance", status_code: 0, detector: "slow_query" })).toBe("Slow query");
  });
  it("counts calls", () => {
    expect(callsText(1)).toBe("1 call");
    expect(callsText(1200)).toBe("1,200 calls");
  });
  it("links evidence to the trace with its offender span opened", () => {
    const trace = "0af7651916cd43dd8448eb211c80319c";
    expect(traceSpanHref("shop", trace, "b7ad6b7169203331")).toBe(`/project/shop/traces/${trace}?span=b7ad6b7169203331`);
    expect(traceSpanHref("shop", trace, "")).toBe(`/project/shop/traces/${trace}`);
    expect(traceSpanHref("shop", trace, "not a span")).toBe(`/project/shop/traces/${trace}`);
  });
  it("groups a trace's findings by span, in order", () => {
    const by = findingsBySpan([
      { span_id: "a", n: 1 },
      { span_id: "b", n: 2 },
      { span_id: "a", n: 3 },
    ]);
    expect([...by.keys()]).toEqual(["a", "b"]);
    expect(by.get("a")?.map((f) => f.n)).toEqual([1, 3]);
    expect(findingsBySpan(null).size).toBe(0);
    expect(findingsBySpan(undefined).size).toBe(0);
  });
});
