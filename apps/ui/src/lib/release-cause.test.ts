import { describe, expect, it } from "vitest";
import type { IncidentRelease, TimelineEntry } from "./identity";
import { timelineText } from "./incidents";
import { minutesText, reasonRows, releaseCauseHeading, releaseCauseLine, releaseDetailHref } from "./release-cause";

const release = (over: Partial<IncidentRelease> = {}): IncidentRelease => ({
  id: "6b1f0c4e-9a59-4b0e-8f53-2a3cf7d1e001",
  version: "v2.41.1",
  app_id: "app-1",
  environment: "production",
  first_seen: "2026-12-14T03:01:00Z",
  first_deploy_at: "2026-12-14T03:02:00Z",
  minutes_after: 10,
  previous: { id: "p", version: "v2.41.0" },
  requests: 1200,
  reasons: [],
  checked_at: "2026-12-14T03:12:00Z",
  ...over,
});

describe("release cause", () => {
  it("says how long after the release the incident started", () => {
    expect(releaseCauseHeading(release())).toBe("Started 10 min after v2.41.1");
    expect(releaseCauseHeading(release({ minutes_after: 0 }))).toBe("Started within a minute of v2.41.1");
    expect(releaseCauseHeading(release({ minutes_after: 125 }))).toBe("Started 2 h 5 min after v2.41.1");
    expect(minutesText(60)).toBe("1 h");
    expect(minutesText(3 * 24 * 60 + 5)).toBe("3 d");
    expect(minutesText(-4)).toBe("0 min");
  });

  it("says what was compared, falling back to first seen without a deploy", () => {
    const when = (iso: string) => iso.slice(11, 16);
    expect(releaseCauseLine(release(), "checkout-api", when)).toBe("checkout-api · production · deployed 03:02 · compared with v2.41.0 over the same 1,200 requests");
    expect(releaseCauseLine(release({ first_deploy_at: null, previous: null }), null, when)).toBe("production · first seen 03:01");
  });

  it("turns the check's reasons into before/after rows, red only for failures", () => {
    const rows = reasonRows([
      { kind: "server_errors", text: "5xx rate 0.1% → 4.2%", rule: "up 1+ pt and doubled", before: 0.001, after: 0.042, unit: "rate" },
      { kind: "new_exception", text: "New error LockTimeoutError", rule: "new type, 10+ events", before: null, after: 312, unit: "events", title: "LockTimeoutError", fingerprint: "00000000000000ab" },
      { kind: "endpoint", text: "POST /checkout/confirm failures", rule: "endpoint fails 5+ pts more", before: 0.002, after: 0.069, unit: "rate", endpoint: "POST /checkout/confirm" },
      { kind: "latency", text: "p95 100 ms → 160 ms", rule: "up 50% and 50+ ms", before: 100, after: 160, unit: "ms" },
    ]);
    expect(rows.map((r) => [r.signal, r.before, r.after, r.rule, r.failed])).toEqual([
      ["5xx rate", "0.1%", "4.2%", "up 1+ pt and doubled", true],
      ["New error LockTimeoutError", "–", "312 events", "new type, 10+ events", true],
      ["POST /checkout/confirm failures", "0.2%", "6.9%", "endpoint fails 5+ pts more", true],
      ["p95 latency", "100 ms", "160 ms", "up 50% and 50+ ms", false],
    ]);
    expect(reasonRows(null)).toEqual([]);
  });

  it("links to the release page", () => {
    expect(releaseDetailHref("shop", "abc")).toBe("/project/shop/releases/abc");
  });

  it("words the release check's timeline entries", () => {
    const entry = (kind: TimelineEntry["kind"], payload: Record<string, unknown>): TimelineEntry => ({
      id: 1,
      at: "2026-12-14T03:12:00Z",
      kind,
      actor: { kind: "detector", user_id: null, label: "Release check" },
      payload,
    });
    expect(timelineText(entry("release_faulty", { version: "v2.41.1", previous_version: "v2.41.0", requests: 1200 }))).toBe(
      "Release check compared v2.41.1 with v2.41.0 over the same 1,200 requests: faulty",
    );
    expect(timelineText(entry("release_faulty", { version: "v2.41.1" }))).toBe("Release check compared v2.41.1: faulty");
    expect(timelineText(entry("release_recovered", { version: "v2.41.1", verdict: "healthy" }))).toBe("Release check: v2.41.1 no longer faulty");
  });
});
