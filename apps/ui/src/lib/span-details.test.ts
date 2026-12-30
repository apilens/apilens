import { describe, expect, it } from "vitest";
import { attributeTree, errorParts, filterAttributes, otherLogAttributes, preciseMs, selfTimeMs, stackTail, usualComparison } from "./span-panel";

const at = (ms: number) => new Date(Date.UTC(2026, 11, 30, 10, 0, 0) + ms).toISOString();

describe("selfTimeMs", () => {
  it("takes out the union of the children, clipped to the span", () => {
    const span = { start: at(0), duration_ms: 100 };
    expect(selfTimeMs(span, [])).toBe(100);
    expect(selfTimeMs(span, [{ start: at(10), duration_ms: 20 }, { start: at(20), duration_ms: 20 }])).toBe(70);
    expect(selfTimeMs(span, [{ start: at(90), duration_ms: 50 }])).toBe(90);
    expect(selfTimeMs(span, [{ start: at(-10), duration_ms: 500 }])).toBe(0);
  });
});

describe("usualComparison", () => {
  it("calls a sub-millisecond difference usual", () => {
    expect(usualComparison(1, 0.52, 50)).toEqual({ text: "About usual", tone: "plain" });
  });
  it("says faster, about usual, slower, and much slower", () => {
    expect(usualComparison(60, 100, 50)).toEqual({ text: "40% faster than usual", tone: "good" });
    expect(usualComparison(105, 100, 50)).toEqual({ text: "About usual", tone: "plain" });
    expect(usualComparison(150, 100, 50)).toEqual({ text: "50% slower than usual", tone: "warn" });
    expect(usualComparison(250, 100, 50)).toEqual({ text: "2.5× slower than usual", tone: "bad" });
    expect(usualComparison(1500, 100, 50)).toEqual({ text: "15× slower than usual", tone: "bad" });
  });
  it("says nothing without enough samples or a usual", () => {
    expect(usualComparison(60, 100, 4)).toBeNull();
    expect(usualComparison(60, 0, 50)).toBeNull();
  });
});

describe("attributeTree", () => {
  it("groups keys sharing a dotted prefix, deeper where they share more", () => {
    const tree = attributeTree([
      ["db.name", "shop"],
      ["db.system", "postgresql"],
      ["http.request.method", "GET"],
      ["http.request.size", "10"],
      ["http.route", "/orders"],
      ["server.address", "pg"],
      ["thread", "main"],
    ]);
    expect(tree.map((n) => [n.type, n.name])).toEqual([
      ["group", "db"],
      ["group", "http"],
      ["leaf", "server.address"],
      ["leaf", "thread"],
    ]);
    const http = tree[1];
    if (http.type !== "group") throw new Error("group");
    expect(http.children.map((n) => [n.type, n.name, n.path])).toEqual([
      ["group", "request", "http.request"],
      ["leaf", "route", "http.route"],
    ]);
  });
});

describe("filterAttributes", () => {
  it("matches keys or values, any case", () => {
    const rows: [string, string][] = [["db.name", "Shop"], ["http.route", "/orders"]];
    expect(filterAttributes(rows, "shop")).toEqual([["db.name", "Shop"]]);
    expect(filterAttributes(rows, "ROUTE")).toEqual([["http.route", "/orders"]]);
    expect(filterAttributes(rows, " ")).toEqual(rows);
  });
});

describe("an error log as one card", () => {
  it("takes the type and message from the exception attributes", () => {
    expect(errorParts("whatever", { "exception.type": "main.PaymentGatewayError", "exception.message": "timed out" })).toEqual({ type: "main.PaymentGatewayError", message: "timed out" });
  });
  it("reads `Type: message` when there are no attributes", () => {
    expect(errorParts("main.PaymentGatewayError: payment gateway timed out", null)).toEqual({ type: "main.PaymentGatewayError", message: "payment gateway timed out" });
    expect(errorParts("connection refused", null)).toEqual({ type: "", message: "connection refused" });
  });
  it("shows a stack's last lines and folds the rest", () => {
    const stack = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`).join("\n");
    expect(stackTail(stack, 8)).toEqual({ shown: Array.from({ length: 8 }, (_, i) => `line ${i + 5}`).join("\n"), folded: 4 });
    expect(stackTail("a\nb", 8)).toEqual({ shown: "a\nb", folded: 0 });
  });
  it("drops the exception's own attributes from the rest", () => {
    expect(otherLogAttributes({ "exception.type": "X", "exception.message": "m", "code.function": "pay" })).toEqual([["code.function", "pay"]]);
  });
});

describe("preciseMs", () => {
  it("reads a span's time exactly", () => {
    expect(preciseMs(0)).toBe("0 ms");
    expect(preciseMs(0.004)).toBe("<0.01 ms");
    expect(preciseMs(0.4213)).toBe("0.42 ms");
    expect(preciseMs(5.14)).toBe("5.1 ms");
    expect(preciseMs(87.4)).toBe("87 ms");
    expect(preciseMs(1250)).toBe("1.25 s");
  });
});
