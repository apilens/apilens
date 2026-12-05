import { describe, expect, it } from "vitest";
import type { TimelineEntry } from "@/lib/identity";
import { incidentTimeline, timelineBar, timelineTick } from "@/lib/incidents";
import { groupTimeline } from "./activity";
import { evidenceRequestId } from "./failing-requests";

describe("evidenceRequestId", () => {
  it("encodes the id the API decodes: base64url of <unix ms>:<trace id>:<span id>", () => {
    const id = evidenceRequestId({ timestamp: "2026-12-05T08:50:49.123Z", trace_id: "977765487fdd96f54b3", span_id: "a1b2" });
    expect(id).toBe(Buffer.from(`${Date.parse("2026-12-05T08:50:49.123Z")}:977765487fdd96f54b3:a1b2`).toString("base64url"));
  });
  it("is null without a trace id", () => {
    expect(evidenceRequestId({ timestamp: "2026-12-05T08:50:49Z", trace_id: "", span_id: "" })).toBeNull();
  });
});

const entry = (id: number, kind: TimelineEntry["kind"], name = ""): TimelineEntry => ({
  id,
  at: `2026-12-05T08:4${id}:00Z`,
  kind,
  actor: { kind: "detector", user_id: null, label: name },
  payload: name ? { source: { name } } : {},
});

describe("groupTimeline", () => {
  it("lists newest first and folds a run of the same entry into one row with a count", () => {
    const rows = groupTimeline([entry(1, "opened"), entry(2, "alert_joined", "New Issue"), entry(3, "alert_joined", "New Issue"), entry(4, "alert_joined", "Error burn")]);
    expect(rows.map((r) => [r.text, r.count])).toEqual([
      ["Alert joined: Error burn", 1],
      ["Alert joined: New Issue", 2],
      ["Incident opened", 1],
    ]);
  });
});

describe("incident timeline", () => {
  const now = Date.parse("2026-12-05T12:00:00Z");
  it("snaps the axis to the smallest round span holding the oldest start", () => {
    expect(incidentTimeline(["2026-12-05T09:00:00Z"], now).span).toBe(6 * 3_600_000);
    expect(incidentTimeline(["2026-12-05T11:30:00Z"], now).span).toBe(3_600_000);
    expect(incidentTimeline([], now).span).toBe(3_600_000);
    expect(incidentTimeline(["2025-01-01T00:00:00Z"], now).span).toBe(30 * 24 * 3_600_000);
  });
  it("places a bar from start to end, or to now while open, clipped at the left edge", () => {
    const axis = { from: now - 4 * 3_600_000, span: 4 * 3_600_000 };
    expect(timelineBar({ started_at: "2026-12-05T10:00:00Z", resolved_at: "2026-12-05T11:00:00Z" }, axis, now)).toEqual({ left: 50, width: 25, clipped: false });
    expect(timelineBar({ started_at: "2026-12-05T10:00:00Z", resolved_at: null }, axis, now)).toEqual({ left: 50, width: 50, clipped: false });
    expect(timelineBar({ started_at: "2026-12-04T00:00:00Z", resolved_at: null }, axis, now)).toEqual({ left: 0, width: 100, clipped: true });
  });
  it("labels ticks in the largest whole unit", () => {
    expect(timelineTick(0)).toBe("now");
    expect(timelineTick(20 * 60_000)).toBe("20m");
    expect(timelineTick(6 * 3_600_000)).toBe("6h");
    expect(timelineTick(3 * 24 * 3_600_000)).toBe("3d");
  });
});
