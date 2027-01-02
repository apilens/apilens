import { describe, expect, it } from "vitest";
import { attrInput, attrText, encodeAttr, parseAttr, parseAttrs, readTyping, typedCond } from "./span-attrs";
import { attrPills, attrRows, withAttr, withoutFilters } from "./trace-filter-bar";
import { parseTracesQuery, tracesSearch } from "./traces";

describe("span attribute conditions", () => {
  it("reads key:op:value, the value keeping its colons", () => {
    expect(parseAttr("db.statement:contains:a:b")).toEqual({ key: "db.statement", op: "contains", value: "a:b" });
    expect(parseAttr("user.id:exists")).toEqual({ key: "user.id", op: "exists", value: "" });
    expect(parseAttr("user.id:exists:junk")).toEqual({ key: "user.id", op: "exists", value: "" });
    for (const bad of ["x", "bad key:eq:1", "k:like:1", "k:eq:", "k:neq"]) expect(parseAttr(bad)).toBeNull();
  });

  it("keeps readable conditions once, at most ten", () => {
    expect(parseAttrs(["k:eq:1", "k:eq:1", "bad", " db.system:exists "])).toEqual(["k:eq:1", "db.system:exists"]);
    expect(parseAttrs(Array.from({ length: 12 }, (_, i) => `k${i}:exists`))).toHaveLength(10);
  });

  it("writes a condition for the URL, the menu and the input", () => {
    const c = { key: "http.status_code", op: "eq" as const, value: "500" };
    expect(encodeAttr(c)).toBe("http.status_code:eq:500");
    expect(attrText(c)).toBe("http.status_code = 500");
    expect(attrInput({ ...c, op: "neq" })).toBe("http.status_code != 500");
  });

  it("reads what is typed in steps", () => {
    expect(readTyping("db.st")).toEqual({ stage: "key", key: "db.st" });
    expect(readTyping("db.statement ")).toEqual({ stage: "op", key: "db.statement" });
    expect(readTyping("db.statement contains ord")).toEqual({ stage: "value", key: "db.statement", op: "contains", value: "ord" });
    expect(typedCond("http.status_code = 500")).toEqual({ key: "http.status_code", op: "eq", value: "500" });
    expect(typedCond("user.id exists")).toEqual({ key: "user.id", op: "exists", value: "" });
    expect(typedCond("db.statement contains")).toBeNull();
  });

  it("goes in and out of the URL with the rest of the page", () => {
    const q = parseTracesQuery({ attr: ["db.system:eq:postgresql", "http.route:contains:/orders"] }, "production");
    expect(q.attrs).toEqual(["db.system:eq:postgresql", "http.route:contains:/orders"]);
    expect(new URLSearchParams(tracesSearch(q)).getAll("attr")).toEqual(q.attrs);
    expect(withoutFilters(q).attrs).toEqual([]);
    expect(withAttr(q, "db.system:eq:postgresql").attrs).toHaveLength(2);
  });
});

describe("the Span attribute field", () => {
  const q = parseTracesQuery({}, "production");
  const href = (next: typeof q) => `/t${tracesSearch(next)}`;

  it("offers keys, then operators, then values", () => {
    const keys = attrRows("db", q, href, [{ value: "db.system", spans: 9 }, { value: "http.route", spans: 3 }], null);
    expect(keys.map((r) => r.text)).toEqual(["db", "db.system"]);
    expect(keys[1].fill).toBe("db.system ");
    const ops = attrRows("db.system ", q, href, null, null);
    expect(ops.map((r) => r.fill ?? "add")).toEqual(["db.system = ", "db.system != ", "db.system contains ", "add"]);
    const vals = attrRows("db.system = post", q, href, null, [{ value: "postgresql", spans: 4 }, { value: "mysql", spans: 1 }]);
    expect(vals.map((r) => r.text)).toEqual(["db.system = post", "postgresql"]);
    expect(decodeURIComponent(vals[1].href ?? "")).toContain("attr=db.system:eq:postgresql");
  });

  it("says in the Traces view that a pill keeps traces by their spans", () => {
    const withOne = { ...q, attrs: ["db.statement:contains:orders"] };
    const [p] = attrPills(withOne, href);
    expect([p.label, p.op, p.value, p.tip]).toEqual(["Span db.statement", "contains", "orders", "Traces with a span where db.statement contains orders"]);
    expect(p.edit.text).toBe("db.statement contains orders");
    const [s] = attrPills({ ...withOne, rows: "spans" }, href);
    expect([s.label, s.tip]).toEqual(["db.statement", "Spans where db.statement contains orders"]);
    expect(new URLSearchParams(p.without.slice(2)).getAll("attr")).toEqual([]);
  });
});
