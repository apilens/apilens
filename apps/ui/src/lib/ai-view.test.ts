import { describe, expect, it } from "vitest";
import { MAX_CALL_OFFSET, aiHref, callsHref, callsParams, drawerOf, filterChips, madeBy, pageableCalls, parseAiQuery, pendingNote, unlinkedNote, unpricedNote } from "./ai-view";
import { agentHasSessions, barSpan, failureText, loopReason, pricingDegradedNote, toolHasSessions, retryOf, sessionTitle, sessionsHref, sessionsParams, toolLabel, turnTimes } from "./ai-view";

describe("parseAiQuery and aiHref", () => {
  it("reads range, window, env and app, and writes them back", () => {
    const app = "5d0c1b2a-3e4f-4a5b-8c6d-7e8f9a0b1c2d";
    const q = parseAiQuery({ range: "7d", env: "production", from: "2026-12-01T10:00:00Z", to: "2026-12-01T12:00:00Z", app, status: "5xx" });
    expect(q).toMatchObject({ range: "7d", from: "2026-12-01T10:00:00Z", to: "2026-12-01T12:00:00Z", env: "production", app, tab: "overview", status: "" });
    expect(aiHref("shop", q)).toBe(`/project/shop/ai?range=7d&from=2026-12-01T10%3A00%3A00Z&to=2026-12-01T12%3A00%3A00Z&env=production&app=${app}`);
  });
  it("writes no window without both ends", () => {
    expect(aiHref("shop", { range: "1h", from: "2026-12-01T10:00:00Z", to: "" })).toBe("/project/shop/ai?range=1h");
  });
  it("falls back to the default range and writes all environments", () => {
    expect(parseAiQuery({ range: "90d" }).range).toBe("24h");
    expect(aiHref("shop", { range: "24h", env: "" })).toBe("/project/shop/ai?range=24h&env=all");
  });
});

describe("unpricedNote", () => {
  it("names the models the cost leaves out", () => {
    expect(unpricedNote([], 0)).toBe("");
    expect(unpricedNote([{ provider: "openai", model: "acme-llm", calls: 1 }], 1)).toBe("1 call to models without a known price is not in any cost: acme-llm (1).");
    // The API lists at most ten models; the count is every unpriced call.
    const many = Array.from({ length: 10 }, (_, i) => ({ provider: "x", model: `m${i}`, calls: 2 }));
    expect(unpricedNote(many, 31)).toBe("31 calls to models without a known price are not in any cost: m0 (2), m1 (2), m2 (2), m3 (2), m4 (2), and others.");
  });
});

describe("the Calls tab's state", () => {
  const base = parseAiQuery({ range: "24h" });
  it("reads the tab, filters and open call, and writes them back", () => {
    const q = parseAiQuery({ range: "1h", tab: "calls", model: "gpt-4o", status: "error", attribution: "job", estimated: "true", call: "abc", consumer: "acme" });
    expect(q).toMatchObject({ tab: "calls", model: "gpt-4o", status: "error", attribution: "job", estimated: true, call: "abc", consumer: "acme" });
    expect(aiHref("shop", q)).toBe("/project/shop/ai?range=1h&env=all&tab=calls&consumer=acme&model=gpt-4o&status=error&attribution=job&estimated=true&call=abc");
  });
  it("drops what it does not know", () => {
    expect(parseAiQuery({ tab: "nope", status: "maybe", attribution: "x", estimated: "1" })).toMatchObject({ tab: "overview", status: "", attribution: "", estimated: false });
  });
  it("links to the calls of one model, endpoint or user under the page's scope", () => {
    const q = { ...base, env: "production", status: "error" as const };
    expect(callsHref("shop", q, { method: "POST", path: "/chat" })).toBe("/project/shop/ai?range=24h&env=production&tab=calls&method=POST&path=%2Fchat");
  });
  it("shows each filter as a chip that removes it", () => {
    const q = { ...base, tab: "calls" as const, model: "gpt-4o", estimated: true, call: "abc" };
    expect(filterChips("shop", q)).toEqual([
      { key: "model", label: "Model gpt-4o", href: "/project/shop/ai?range=24h&env=all&tab=calls&estimated=true" },
      { key: "estimated", label: "Estimated tokens", href: "/project/shop/ai?range=24h&env=all&tab=calls&model=gpt-4o" },
    ]);
  });
});

describe("madeBy and unlinkedNote", () => {
  it("says what made a call, and why it has no request", () => {
    expect(madeBy({ method: "post", path: "/chat", job_name: "", attribution: "request" })).toBe("POST /chat");
    expect(madeBy({ method: "", path: "", job_name: "nightly", attribution: "job" })).toBe("job nightly");
    expect(madeBy({ method: "", path: "", job_name: "", attribution: "propagated" })).toBe("handed-off work");
    expect(unlinkedNote({ path: "/chat", attribution: "request", job_name: "" }, true)).toBe("");
    expect(unlinkedNote({ path: "/chat", attribution: "request", job_name: "" }, false)).toMatch(/not kept/);
    expect(unlinkedNote({ path: "", attribution: "job", job_name: "nightly" }, false)).toBe("Made by the background job nightly, not while serving a request.");
  });
});

describe("the Calls tab's reads", () => {
  it("sends only the filters that are set", () => {
    const q = parseAiQuery({ tab: "calls", model: "gpt-4o", estimated: "true", status: "" });
    expect(callsParams(q)).toEqual({ model: "gpt-4o", estimated: true });
  });
  it("offers pages up to the one starting at the API's furthest offset", () => {
    expect(pageableCalls(120, 50)).toBe(120);
    expect(pageableCalls(40_000, 50)).toBe(MAX_CALL_OFFSET + 50);
  });
  it("opens the call's drawer from its read", () => {
    const detail = { call: {} as never, request_id: "" };
    expect(drawerOf("", detail)).toBeNull();
    expect(drawerOf("abc", detail)).toEqual({ kind: "ok", detail });
    expect(drawerOf("abc", 404)).toEqual({ kind: "missing" });
    expect(drawerOf("abc", null)).toEqual({ kind: "error" });
  });
  it("labels the outcome and attribution chips, each removing only itself", () => {
    const q = { ...parseAiQuery({ range: "24h" }), tab: "calls" as const, status: "error" as const, attribution: "propagated" as const };
    expect(filterChips("shop", q)).toEqual([
      { key: "status", label: "Failed", href: "/project/shop/ai?range=24h&env=all&tab=calls&attribution=propagated" },
      { key: "attribution", label: "Handed-off work", href: "/project/shop/ai?range=24h&env=all&tab=calls&status=error" },
    ]);
  });
});

describe("madeBy and unlinkedNote, every attribution", () => {
  it("names a job without a name, handed-off work and unlinked calls", () => {
    expect(madeBy({ method: "", path: "", job_name: "", attribution: "job" })).toBe("a background job");
    expect(madeBy({ method: "", path: "", job_name: "", attribution: "none" })).toBe("not linked to a request");
    expect(unlinkedNote({ path: "", attribution: "job", job_name: "" }, false)).toBe("Made by a background job, not while serving a request.");
    expect(unlinkedNote({ path: "", attribution: "propagated", job_name: "" }, false)).toMatch(/handed off from a request/);
    expect(unlinkedNote({ path: "", attribution: "none", job_name: "" }, false)).toBe("Made outside any request the SDK could link it to.");
  });
});

describe("the Sessions tab", () => {
  const base = parseAiQuery({ range: "24h", tab: "sessions", agent: "support-bot", tool: "search_docs", session: "c:chat-1" });
  it("reads and writes the tab's filters and open session", () => {
    expect(base).toMatchObject({ tab: "sessions", agent: "support-bot", tool: "search_docs", session: "c:chat-1" });
    expect(aiHref("shop", base)).toBe("/project/shop/ai?range=24h&env=all&tab=sessions&agent=support-bot&tool=search_docs&session=c%3Achat-1");
    // Other tabs never carry them.
    expect(aiHref("shop", { ...base, tab: "calls" })).toBe("/project/shop/ai?range=24h&env=all&tab=calls");
  });
  it("links to the list (keeping its filters) or a session", () => {
    expect(sessionsHref("shop", base, { session: "" })).toBe("/project/shop/ai?range=24h&env=all&tab=sessions&agent=support-bot&tool=search_docs");
    expect(sessionsHref("shop", base, { session: "", tool: "get_order", agent: "" })).toBe("/project/shop/ai?range=24h&env=all&tab=sessions&tool=get_order");
    expect(sessionsParams(base)).toEqual({ agent: "support-bot", tool: "search_docs" });
  });
  it("names a session and its tools", () => {
    expect(sessionTitle({ kind: "conversation", conversation_id: "chat-1", key: "c:chat-1" })).toBe("chat-1");
    expect(sessionTitle({ kind: "run", conversation_id: "", key: "t:4bf92f3577b34da6" }, "POST /chat")).toBe("POST /chat");
    expect(sessionTitle({ kind: "run", conversation_id: "", key: "t:4bf92f3577b34da6" })).toBe("4bf92f35");
    expect(toolLabel({ name: "search_docs", calls: 3 })).toBe("search_docs ×3");
    expect(toolLabel({ name: "get_order", calls: 1 })).toBe("get_order");
  });
  it("places a stretch on a turn's timing bar, within the bar", () => {
    expect(barSpan(1000, 2000, 1500, 500)).toEqual({ left: 25, width: 25 });
    expect(barSpan(1000, 2000, 2800, 900)).toEqual({ left: 90, width: 10 });
    expect(barSpan(1000, 0, 1500, 500)).toEqual({ left: 0, width: 0 });
  });
});

describe("a turn's loop, time and retries", () => {
  it("says why a turn may be looping", () => {
    expect(loopReason({ loop: true, loop_tool: "search_docs", loop_run: 4, steps: [] })).toBe("search_docs asked for in 4 steps in a row");
    expect(loopReason({ loop: true, loop_tool: "", loop_run: 0, steps: Array(16).fill(0) })).toBe("16 model steps in one turn");
    expect(loopReason({ loop: false, loop_tool: "", loop_run: 0, steps: [] })).toBe("");
  });
  it("splits a turn's time into model, tools and the rest", () => {
    const work = (ms: number) => ({ work: { duration_ms: ms } });
    expect(turnTimes({ duration_ms: 10_000, model_ms: 6_000, steps: [work(1_500), work(500)] })).toEqual({ model: 6_000, tools: 2_000, other: 2_000 });
    // Never negative when the parts overlap the measured span.
    expect(turnTimes({ duration_ms: 1_000, model_ms: 900, steps: [work(400)] }).other).toBe(0);
  });
  it("marks a step that repeats a failed one", () => {
    const step = (status: string, input: number, spans = 0) => ({ call: { status, usage: { input, cache_read: 0 } }, work: { spans } });
    const steps = [step("ok", 8100, 1), step("error", 8600), step("ok", 8620), step("ok", 9300)];
    expect(retryOf(steps, 2)).toBe(2);
    expect(retryOf(steps, 3)).toBe(0);
    expect(retryOf(steps, 0)).toBe(0);
    // A failed step whose tools ran first, or a very different input, is not retried.
    expect(retryOf([step("error", 8600, 2), step("ok", 8600)], 1)).toBe(0);
    expect(retryOf([step("error", 8600), step("ok", 12_000)], 1)).toBe(0);
  });
});

describe("pricingDegradedNote (P9 review round 2)", () => {
  it("speaks only when an AI read says some prices could not be read", () => {
    expect(pricingDegradedNote({ pricing_degraded: true })).toMatch(/could not be read/);
    expect(pricingDegradedNote({ pricing_degraded: false })).toBe("");
    expect(pricingDegradedNote(null)).toBe("");
    expect(pricingDegradedNote(404)).toBe("");
  });
});

describe("the Tools & agents tab", () => {
  it("is a tab of its own in the URL", () => {
    const q = parseAiQuery({ tab: "tools", range: "24h" });
    expect(q.tab).toBe("tools");
    expect(aiHref("shop", { range: "24h", tab: "tools" })).toBe("/project/shop/ai?range=24h&tab=tools");
  });
  it("links an agent and a tool to the Sessions they ran in", () => {
    const q = parseAiQuery({ tab: "tools", range: "24h" });
    expect(sessionsHref("shop", q, { agent: "researcher", tool: "", session: "" })).toBe("/project/shop/ai?range=24h&env=all&tab=sessions&agent=researcher");
    expect(sessionsHref("shop", q, { tool: "search_web", agent: "", session: "" })).toBe("/project/shop/ai?range=24h&env=all&tab=sessions&tool=search_web");
  });
  it("says failures with their share", () => {
    expect(failureText(0, 10)).toBe("0");
    expect(failureText(2, 42)).toBe("2 of 42 (5%)");
    expect(failureText(1, 400)).toBe("1 of 400 (<1%)");
    expect(failureText(3, 0)).toBe("3");
  });
});

describe("pendingNote", () => {
  it("says how many framework calls are still being linked, or nothing", () => {
    expect(pendingNote(0)).toBe("");
    expect(pendingNote(1)).toBe("1 call from framework spans is still being linked to its request; it joins these figures within a few minutes.");
    expect(pendingNote(1200)).toBe("1,200 calls from framework spans are still being linked to their requests; they join these figures within a few minutes.");
  });
});

describe("Tools & agents links to Sessions", () => {
  it("links an agent only when it has model calls, a tool only when a model asked for it by name", () => {
    expect(agentHasSessions({ calls: 3 })).toBe(true);
    expect(agentHasSessions({ calls: 0 })).toBe(false);
    expect(toolHasSessions({ asked_calls: 2 })).toBe(true);
    expect(toolHasSessions({ asked_calls: 0 })).toBe(false);
  });
});
