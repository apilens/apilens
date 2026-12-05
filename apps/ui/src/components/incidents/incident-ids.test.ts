import { describe, expect, it } from "vitest";
import type { TimelineEntry } from "@/lib/identity";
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
