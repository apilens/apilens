import { describe, expect, it } from "vitest";
import { DEFAULT_PREFS, OPT_IN, autoHidden, densityRowH, droppedAt, gridTemplate, isShown, moveColumn, readPrefs, visibleColumns } from "./explore-columns";

const row = (app: string, env: string, consumer = "", release = "v1") => ({ app_id: app, environment: env, consumer_id: consumer, consumer_name: "", release });

describe("readPrefs", () => {
  it("keeps known columns, adds missing ones at their default place, drops the rest", () => {
    expect(readPrefs({ order: ["path", "nope", "time", "path"], shown: { app: true, bogus: false, env: "yes" } })).toEqual({
      order: ["path", "app", "release", "commit", "env", "latency", "consumer", "size", "db_ms", "http_ms", "time", "status", "method"],
      shown: { app: true },
      density: "compact",
    });
    expect(readPrefs(null)).toEqual(DEFAULT_PREFS);
    expect(readPrefs({ order: [], shown: {} }).order).toEqual(DEFAULT_PREFS.order);
  });

  it("reads prefs stored before Release and Commit, putting them after App", () => {
    const old = { order: ["time", "status", "method", "path", "app", "env", "latency", "consumer", "size", "db_ms", "http_ms"], shown: { env: false }, density: "comfortable" };
    expect(readPrefs(old)).toEqual({
      order: ["time", "status", "method", "path", "app", "release", "commit", "env", "latency", "consumer", "size", "db_ms", "http_ms"],
      shown: { env: false },
      density: "comfortable",
    });
    // A reordered table keeps its order; the new columns follow App wherever it went.
    expect(readPrefs({ order: ["app", "time", "path", "status", "method", "env", "latency", "consumer", "size", "db_ms", "http_ms"], shown: {} }).order).toEqual([
      "app",
      "release",
      "commit",
      "time",
      "path",
      "status",
      "method",
      "env",
      "latency",
      "consumer",
      "size",
      "db_ms",
      "http_ms",
    ]);
    // Release is on and Commit off for them, as for everyone.
    const prefs = readPrefs(old);
    expect(isShown(prefs, new Set(), "release")).toBe(true);
    expect(isShown(prefs, new Set(), "commit")).toBe(false);
  });

  it("keeps the density, reading older prefs and unknown values as compact", () => {
    expect(readPrefs({ order: [], shown: {}, density: "comfortable" }).density).toBe("comfortable");
    expect(readPrefs({ order: [], shown: {} }).density).toBe("compact");
    expect(readPrefs({ order: [], shown: {}, density: "huge" }).density).toBe("compact");
    expect(DEFAULT_PREFS.density).toBe("compact");
  });
});

describe("densityRowH", () => {
  it("is 32px compact and 40px comfortable", () => {
    expect(densityRowH("compact")).toBe(32);
    expect(densityRowH("comfortable")).toBe(40);
    expect(densityRowH(undefined)).toBe(32);
  });
});

describe("autoHidden and visibleColumns", () => {
  it("hides App and Env with one value, Consumer and Release with none", () => {
    expect([...autoHidden([row("a", "prod"), row("a", "prod")])].sort()).toEqual(["app", "consumer", "env"]);
    expect([...autoHidden([row("a", "prod", "c1"), row("b", "staging")])]).toEqual([]);
    expect([...autoHidden([row("a", "prod", "c1", ""), row("b", "staging", "", " ")])]).toEqual(["release"]);
    expect([...autoHidden([row("a", "prod", "c1", ""), row("b", "staging", "", "v2")])]).toEqual([]);
    expect([...autoHidden([])]).toEqual([]);
  });

  it("lets the viewer's choice win over hiding itself", () => {
    const auto = new Set(["app"] as const);
    expect(isShown(DEFAULT_PREFS, auto, "app")).toBe(false);
    expect(isShown({ ...DEFAULT_PREFS, shown: { app: true } }, auto, "app")).toBe(true);
    expect(isShown({ ...DEFAULT_PREFS, shown: { latency: false } }, auto, "latency")).toBe(false);
  });

  it("drops columns by width, keeping Time and Path", () => {
    expect(visibleColumns(DEFAULT_PREFS, new Set(), 1200)).toEqual(["time", "status", "method", "path", "app", "release", "env", "latency", "consumer", "size"]);
    expect(visibleColumns(DEFAULT_PREFS, new Set(), 800)).toEqual(["time", "status", "method", "path", "latency", "consumer"]);
    expect(visibleColumns(DEFAULT_PREFS, new Set(), 500)).toEqual(["time", "status", "path", "latency", "consumer"]);
    expect(visibleColumns({ ...DEFAULT_PREFS, shown: { time: false, path: false } }, new Set(), 1200)).toContain("path");
    expect([...droppedAt(0)]).toEqual([]);
  });

  it("keeps Commit, DB time and Outbound time off until turned on", () => {
    expect([...OPT_IN].sort()).toEqual(["commit", "db_ms", "http_ms"]);
    expect(isShown(DEFAULT_PREFS, new Set(), "commit")).toBe(false);
    expect(isShown({ ...DEFAULT_PREFS, shown: { commit: true } }, new Set(), "commit")).toBe(true);
    expect(isShown(DEFAULT_PREFS, new Set(), "db_ms")).toBe(false);
    expect(isShown(DEFAULT_PREFS, new Set(), "http_ms")).toBe(false);
    // They are not columns that hide themselves, so the chooser never calls them empty.
    expect([...autoHidden([row("a", "prod")])]).not.toContain("db_ms");
    const on = { ...DEFAULT_PREFS, shown: { db_ms: true, http_ms: true } };
    expect(isShown(on, new Set(), "db_ms")).toBe(true);
    expect(visibleColumns(on, new Set(), 1200)).toEqual(["time", "status", "method", "path", "app", "release", "env", "latency", "consumer", "size", "db_ms", "http_ms"]);
    // Narrow tables drop them with Size.
    expect(visibleColumns(on, new Set(), 800)).toEqual(["time", "status", "method", "path", "latency", "consumer"]);
  });
});

describe("moveColumn and gridTemplate", () => {
  it("moves a column and builds the tracks", () => {
    expect(moveColumn(["time", "status", "path"], "path", 0)).toEqual(["path", "time", "status"]);
    expect(moveColumn(["time", "status", "path"], "time", 9)).toEqual(["status", "path", "time"]);
    expect(gridTemplate(["time", "path"])).toBe("28px 150px minmax(140px, 1fr)");
    expect(gridTemplate(["app", "release", "commit"])).toBe("28px 120px 96px 96px");
  });
});
