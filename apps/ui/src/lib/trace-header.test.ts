import { describe, expect, it } from "vitest";
import { clientLabel, relativeTime, vitalRating, vitalValue } from "./trace-header";

describe("relativeTime", () => {
  const now = Date.parse("2026-12-30T12:00:00Z");
  it("says how long ago in plain words", () => {
    expect(relativeTime(now - 10_000, now)).toBe("just now");
    expect(relativeTime(now - 5 * 60_000, now)).toBe("5 min ago");
    expect(relativeTime(now - 2 * 3_600_000, now)).toBe("2 hr ago");
    expect(relativeTime(now - 26 * 3_600_000, now)).toBe("1 day ago");
    expect(relativeTime(now - 3 * 86_400_000, now)).toBe("3 days ago");
    expect(relativeTime(now + 60_000, now)).toBe("just now");
  });
});

describe("clientLabel", () => {
  it("names a browser and its major version", () => {
    expect(clientLabel("Mozilla/5.0 (Macintosh) Gecko/20100101 Firefox/139.0")).toBe("Firefox 139");
    expect(clientLabel("Mozilla/5.0 (X11) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")).toBe("Chrome 131");
    expect(clientLabel("Mozilla/5.0 AppleWebKit/537.36 Chrome/131.0 Safari/537.36 Edg/131.0")).toBe("Edge 131");
    expect(clientLabel("Mozilla/5.0 (Macintosh) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Safari/605.1.15")).toBe("Safari 18");
  });
  it("names a tool by its own name and version", () => {
    expect(clientLabel("curl/8.14.1")).toBe("curl 8.14.1");
    expect(clientLabel("python-httpx/0.28.1")).toBe("python-httpx 0.28.1");
    expect(clientLabel("")).toBe("");
  });
});

describe("web vitals", () => {
  it("rates each vital by its thresholds", () => {
    expect(vitalRating("LCP", 2100)).toBe("good");
    expect(vitalRating("LCP", 3000)).toBe("fair");
    expect(vitalRating("LCP", 4500)).toBe("poor");
    expect(vitalRating("CLS", 0.05)).toBe("good");
    expect(vitalRating("CLS", 0.3)).toBe("poor");
    expect(vitalRating("INP", 200)).toBe("good");
  });
  it("writes values as they read", () => {
    expect(vitalValue("LCP", 2100)).toBe("2.1 s");
    expect(vitalValue("TTFB", 82.4)).toBe("82 ms");
    expect(vitalValue("CLS", 0.051)).toBe("0.05");
  });
});
