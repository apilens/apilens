import { describe, expect, it } from "vitest";
import { environmentsText, issueActions, issueHistory, issueHref, issuesHref, parseIssuesQuery } from "./issues";

describe("parseIssuesQuery", () => {
  it("defaults to the last 7 days, newest first", () => {
    expect(parseIssuesQuery({})).toEqual({ range: "7d", env: "", status: "", sort: "last_seen" });
  });

  it("reads what the URL names and ignores what it does not know", () => {
    expect(parseIssuesQuery({ range: "30d", env: "staging", status: "resolved", sort: "occurrences" })).toEqual({
      range: "30d",
      env: "staging",
      status: "resolved",
      sort: "occurrences",
    });
    expect(parseIssuesQuery({ range: "2y", status: "open", sort: "x" })).toEqual({ range: "7d", env: "", status: "", sort: "last_seen" });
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
    expect(issueActions("unresolved")).toEqual([{ label: "Resolve", to: "resolved" }, { label: "Ignore", to: "ignored" }]);
    expect(issueActions("resolved")).toEqual([{ label: "Unresolve", to: "unresolved" }, { label: "Ignore", to: "ignored" }]);
    expect(issueActions("ignored")).toEqual([{ label: "Unignore", to: "unresolved" }]);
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
