import { describe, expect, it } from "vitest";
import { type ReleaseMarker, chipLabel, chipLeft, groupMarkers, placeMarkers } from "./release-markers";

const start = Date.parse("2026-12-28T10:00:00Z");
const end = Date.parse("2026-12-28T11:00:00Z");
const m = (release: string, minute: number): ReleaseMarker => {
  const at = new Date(start + minute * 60_000).toISOString();
  return { release, commit: "", first_seen: at, at };
};

describe("placeMarkers", () => {
  it("places markers by time across the plot, oldest first", () => {
    const placed = placeMarkers([m("v3", 45), m("v1", 0), m("v2", 30)], start, end, 600);
    expect(placed.map((p) => [p.marker.release, p.x])).toEqual([
      ["v1", 0],
      ["v2", 300],
      ["v3", 450],
    ]);
  });

  it("leaves out markers outside the window or with a bad time", () => {
    const bad = { ...m("bad", 10), at: "soon" };
    expect(placeMarkers([m("before", -1), m("end", 60), bad, m("in", 59)], start, end, 600).map((p) => p.marker.release)).toEqual(["in"]);
  });

  it("places nothing on an empty window or plot", () => {
    expect(placeMarkers([m("v1", 10)], end, start, 600)).toEqual([]);
    expect(placeMarkers([m("v1", 10)], start, end, 0)).toEqual([]);
  });

  it("uses the deploy time when the API placed the marker there", () => {
    const deployed = { ...m("v1", 30), deployed_at: new Date(start + 6 * 60_000).toISOString(), at: new Date(start + 6 * 60_000).toISOString() };
    expect(placeMarkers([deployed], start, end, 600)[0].x).toBe(60);
  });
});

describe("groupMarkers", () => {
  it("keeps markers far apart as chips of their own", () => {
    const groups = groupMarkers(placeMarkers([m("v1", 0), m("v2", 30)], start, end, 600));
    expect(groups.map((g) => [g.x, chipLabel(g)])).toEqual([
      [0, "v1"],
      [300, "v2"],
    ]);
  });

  it("collapses markers closer than the gap into one chip at the first", () => {
    // 600px for 60 minutes: one minute is 10px.
    const groups = groupMarkers(placeMarkers([m("v1", 10), m("v2", 12), m("v3", 15), m("v4", 40)], start, end, 600));
    expect(groups.map((g) => [g.x, chipLabel(g), g.markers.map((p) => p.marker.release)])).toEqual([
      [100, "3 releases", ["v1", "v2", "v3"]],
      [400, "v4", ["v4"]],
    ]);
  });

  it("measures the gap from the chip's first marker, so a chain does not grow forever", () => {
    const groups = groupMarkers(placeMarkers([m("a", 0), m("b", 5), m("c", 10)], start, end, 600), 84);
    expect(groups.map((g) => g.markers.length)).toEqual([2, 1]);
  });

  it("is empty for no markers", () => {
    expect(groupMarkers([])).toEqual([]);
  });
});

describe("chipLeft", () => {
  it("keeps the chip inside the plot", () => {
    expect(chipLeft(100, 600)).toBe(100);
    expect(chipLeft(590, 600, 84)).toBe(516);
    expect(chipLeft(-5, 600)).toBe(0);
  });
});
