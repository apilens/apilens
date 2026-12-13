import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { beaconBatches, cleanup, resetPage, setVisibility, start, stubBeacon, tick, UUID_V4 } from "./helpers";

type Report = (metric: { name: string; id: string; value: number; navigationType?: string }) => void;

const vitals = vi.hoisted(() => ({
  onLCP: vi.fn(),
  onINP: vi.fn(),
  onCLS: vi.fn(),
  onFCP: vi.fn(),
  onTTFB: vi.fn(),
}));
vi.mock("web-vitals", () => vitals);

const NAMES = ["LCP", "INP", "CLS", "FCP", "TTFB"] as const;

/** Call the callback the SDK registered for a metric, as web-vitals would. */
function report(name: (typeof NAMES)[number], value: number, extra: { id?: string; navigationType?: string } = {}): void {
  const register = vitals[`on${name}`];
  const callback = register.mock.calls[register.mock.calls.length - 1][0] as Report;
  callback({ name, value, id: extra.id ?? `v5-1700000000000-${name}`, navigationType: extra.navigationType ?? "navigate" });
}

beforeEach(() => {
  resetPage();
  for (const name of NAMES) vitals[`on${name}`].mockClear();
});
afterEach(cleanup);

describe("vitals", () => {
  it("registers the five metrics once, reporting final values only", () => {
    start({ trackVitals: true });
    for (const name of NAMES) {
      const register = vitals[`on${name}`];
      expect(register).toHaveBeenCalledTimes(1);
      expect(register.mock.calls[0][0]).toBeTypeOf("function");
      expect(register.mock.calls[0][1]).toEqual({ reportAllChanges: false });
    }
  });

  it("is on by default", () => {
    start({ trackVitals: undefined });
    expect(vitals.onLCP).toHaveBeenCalledTimes(1);
  });

  it("registers nothing when trackVitals is false", () => {
    start({ trackVitals: false });
    for (const name of NAMES) expect(vitals[`on${name}`]).not.toHaveBeenCalled();
  });

  it("registers nothing when the session is not sampled", () => {
    start({ trackVitals: true, sessionSampleRate: 0 });
    for (const name of NAMES) expect(vitals[`on${name}`]).not.toHaveBeenCalled();
  });

  it("maps a metric to a vital event", async () => {
    const { ofType } = start({ trackVitals: true });
    report("LCP", 1834.5, { id: "v5-1765188000000-4838395028143" });
    const [view] = await ofType("view");
    const [vital] = await ofType("vital");
    expect(vital).toEqual({
      type: "vital",
      id: "v5-1765188000000-4838395028143",
      timestamp: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/),
      view_id: view.id,
      view_name: "/orders/{id}",
      view_path: "/orders/42",
      name: "LCP",
      value: 1834.5,
      navigation_type: "navigate",
    });
    expect(view.id).toMatch(UUID_V4);
  });

  it("sends all five names with their values", async () => {
    const { ofType } = start({ trackVitals: true });
    report("TTFB", 120);
    report("FCP", 640.2);
    report("LCP", 1200);
    report("INP", 96);
    report("CLS", 0.042);
    expect((await ofType("vital")).map((v) => [v.name, v.value])).toEqual([
      ["TTFB", 120],
      ["FCP", 640.2],
      ["LCP", 1200],
      ["INP", 96],
      ["CLS", 0.042],
    ]);
  });

  it.each([
    ["navigate", "navigate"],
    ["reload", "reload"],
    ["back-forward", "back_forward"],
    ["back-forward-cache", "restore"],
    ["prerender", "navigate"],
    ["restore", "navigate"],
  ])("maps web-vitals navigation type %s to %s", async (from, to) => {
    const { ofType } = start({ trackVitals: true });
    report("LCP", 900, { navigationType: from });
    expect((await ofType("vital"))[0].navigation_type).toBe(to);
  });

  it("drops values outside the accepted range", async () => {
    const { ofType } = start({ trackVitals: true });
    report("LCP", 60000.1, { id: "a" });
    report("INP", 90000, { id: "b" });
    report("CLS", 100.5, { id: "c" });
    report("FCP", -1, { id: "d" });
    report("TTFB", Number.NaN, { id: "e" });
    report("TTFB", Number.POSITIVE_INFINITY, { id: "f" });
    report("LCP", 60000, { id: "g" });
    report("CLS", 100, { id: "h" });
    report("CLS", 0, { id: "i" });
    expect((await ofType("vital")).map((v) => v.id)).toEqual(["g", "h", "i"]);
  });

  it("attributes LCP, FCP and TTFB to the view of the document load, CLS and INP to the current view", async () => {
    const { ofType } = start({ trackVitals: true });
    history.pushState({}, "", "/customers/7");
    for (const name of NAMES) report(name, 1);
    const [first, second] = await ofType("view");
    const byName = Object.fromEntries((await ofType("vital")).map((v) => [v.name, v]));
    for (const name of ["LCP", "FCP", "TTFB"]) {
      expect(byName[name]).toMatchObject({ view_id: first.id, view_name: "/orders/{id}", view_path: "/orders/42" });
    }
    for (const name of ["CLS", "INP"]) {
      expect(byName[name]).toMatchObject({ view_id: second.id, view_name: "/customers/{id}", view_path: "/customers/7" });
    }
  });

  it("after a bfcache restore, load metrics belong to the restored view", async () => {
    const { ofType } = start({ trackVitals: true });
    window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
    report("LCP", 310, { navigationType: "back-forward-cache" });
    report("CLS", 0.01, { navigationType: "back-forward-cache" });
    const views = await ofType("view");
    expect(views.map((v) => v.navigation_type)).toEqual(["navigate", "restore"]);
    for (const vital of await ofType("vital")) {
      expect(vital).toMatchObject({ view_id: views[1].id, navigation_type: "restore" });
    }
  });

  it("keeps the metric's id when the same metric is reported again", async () => {
    const { ofType } = start({ trackVitals: true });
    report("CLS", 0.05, { id: "v5-1-cls" });
    report("CLS", 0.21, { id: "v5-1-cls" });
    const sent = await ofType("vital");
    expect(sent.map((v) => [v.id, v.value])).toEqual([
      ["v5-1-cls", 0.05],
      ["v5-1-cls", 0.21],
    ]);
  });

  it("cuts a metric id to 64 characters", async () => {
    const { ofType } = start({ trackVitals: true });
    report("LCP", 1, { id: "x".repeat(100) });
    expect((await ofType("vital"))[0].id).toBe("x".repeat(64));
  });

  it("sends a metric reported while the page is hidden right away, by beacon", async () => {
    const beacon = stubBeacon(true);
    const { ingest } = start({ trackVitals: true });
    setVisibility("hidden"); // web-vitals reports CLS, INP and LCP at this point
    report("CLS", 0.12);
    report("INP", 180);
    report("LCP", 2100);
    await tick();
    expect(ingest).not.toHaveBeenCalled();
    const sent = await beaconBatches(beacon);
    expect(sent.flatMap((b) => b.events).map((e) => (e.type === "vital" ? e.name : e.type))).toEqual(["view", "CLS", "INP", "LCP"]);
  });

  it("carries the attributes and goes through beforeSend", async () => {
    const { rum, ofType } = start({
      trackVitals: true,
      beforeSend: (event) => (event.type === "vital" && event.name === "FCP" ? null : event),
    });
    rum.setAttributes({ plan: "pro" });
    report("FCP", 500);
    report("LCP", 900);
    const sent = await ofType("vital");
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ name: "LCP", attributes: { plan: "pro" } });
  });

  it("is silent after shutdown, though web-vitals cannot be unsubscribed", async () => {
    const { rum, ingest } = start({ trackVitals: true });
    await rum.flush();
    rum.shutdown();
    report("CLS", 0.3);
    report("LCP", 2000);
    await tick();
    await rum.flush();
    expect(ingest).toHaveBeenCalledTimes(1);
  });

  it("an exception inside the SDK does not reach web-vitals", () => {
    start({
      trackVitals: true,
      beforeSend: () => {
        throw new Error("host bug");
      },
    });
    expect(() => report("LCP", 100)).not.toThrow();
    expect(() => (vitals.onLCP.mock.calls[0][0] as (m: unknown) => void)(undefined)).not.toThrow();
  });

  it("starts even when web-vitals throws on registration", async () => {
    vitals.onLCP.mockImplementationOnce(() => {
      throw new Error("PerformanceObserver is not supported");
    });
    const { ofType } = start({ trackVitals: true });
    expect(await ofType("view")).toHaveLength(1);
  });
});
