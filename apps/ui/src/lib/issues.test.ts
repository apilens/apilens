import { describe, expect, it } from "vitest";
import { environmentsText, issueHref, issuesHref, parseIssuesQuery } from "./issues";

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
