import { describe, expect, it } from "vitest";
import { DEFAULT_PREFS, OPT_IN, autoHidden, densityRowH, droppedAt, gridTemplate, isShown, moveColumn, readPrefs, visibleColumns } from "./explore-columns";

const row = (app: string, env: string, consumer = "") => ({ app_id: app, environment: env, consumer_id: consumer, consumer_name: "" });

describe("readPrefs", () => {
  it("keeps known columns, adds missing ones, drops the rest", () => {
    expect(readPrefs({ order: ["path", "nope", "time", "path"], shown: { app: true, bogus: false, env: "yes" } })).toEqual({
      order: ["path", "time", "status", "method", "app", "env", "latency", "consumer", "size", "db_ms", "http_ms"],
      shown: { app: true },
      density: "compact",
    });
    expect(readPrefs(null)).toEqual(DEFAULT_PREFS);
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
  it("hides App and Env with one value, Consumer with none", () => {
    expect([...autoHidden([row("a", "prod"), row("a", "prod")])].sort()).toEqual(["app", "consumer", "env"]);
    expect([...autoHidden([row("a", "prod", "c1"), row("b", "staging")])]).toEqual([]);
    expect([...autoHidden([])]).toEqual([]);
  });

  it("lets the viewer's choice win over hiding itself", () => {
    const auto = new Set(["app"] as const);
    expect(isShown(DEFAULT_PREFS, auto, "app")).toBe(false);
    expect(isShown({ ...DEFAULT_PREFS, shown: { app: true } }, auto, "app")).toBe(true);
    expect(isShown({ ...DEFAULT_PREFS, shown: { latency: false } }, auto, "latency")).toBe(false);
  });

  it("drops columns by width, keeping Time and Path", () => {
    expect(visibleColumns(DEFAULT_PREFS, new Set(), 1200)).toEqual(["time", "status", "method", "path", "app", "env", "latency", "consumer", "size"]);
    expect(visibleColumns(DEFAULT_PREFS, new Set(), 800)).toEqual(["time", "status", "method", "path", "latency", "consumer"]);
    expect(visibleColumns(DEFAULT_PREFS, new Set(), 500)).toEqual(["time", "status", "path", "latency", "consumer"]);
    expect(visibleColumns({ ...DEFAULT_PREFS, shown: { time: false, path: false } }, new Set(), 1200)).toContain("path");
    expect([...droppedAt(0)]).toEqual([]);
  });

  it("keeps DB time and Outbound time off until turned on", () => {
    expect([...OPT_IN].sort()).toEqual(["db_ms", "http_ms"]);
    expect(isShown(DEFAULT_PREFS, new Set(), "db_ms")).toBe(false);
    expect(isShown(DEFAULT_PREFS, new Set(), "http_ms")).toBe(false);
    // They are not columns that hide themselves, so the chooser never calls them empty.
    expect([...autoHidden([row("a", "prod")])]).not.toContain("db_ms");
    const on = { ...DEFAULT_PREFS, shown: { db_ms: true, http_ms: true } };
    expect(isShown(on, new Set(), "db_ms")).toBe(true);
    expect(visibleColumns(on, new Set(), 1200)).toEqual(["time", "status", "method", "path", "app", "env", "latency", "consumer", "size", "db_ms", "http_ms"]);
    // Narrow tables drop them with Size.
    expect(visibleColumns(on, new Set(), 800)).toEqual(["time", "status", "method", "path", "latency", "consumer"]);
  });
});

describe("moveColumn and gridTemplate", () => {
  it("moves a column and builds the tracks", () => {
    expect(moveColumn(["time", "status", "path"], "path", 0)).toEqual(["path", "time", "status"]);
    expect(moveColumn(["time", "status", "path"], "time", 9)).toEqual(["status", "path", "time"]);
    expect(gridTemplate(["time", "path"])).toBe("28px 150px minmax(140px, 1fr)");
  });
});
