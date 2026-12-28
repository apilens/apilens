import { describe, expect, it } from "vitest";
import type { AppEnvironmentReport } from "./identity";
import { NO_VALUE, appEnvironmentsText, appSdkText, lastSeenShort, removeExplainer, sdkLanguage } from "./settings-apps";

const report = (p: Partial<AppEnvironmentReport>): AppEnvironmentReport => ({
  environment: "production",
  framework: "fastapi",
  framework_version: "0.115.0",
  runtime_version: "3.13.1",
  sdk_version: "0.5.0",
  config: {},
  received_at: "2026-12-28T10:00:00Z",
  ...p,
});

describe("sdkLanguage", () => {
  it("names the language from the framework", () => {
    expect(sdkLanguage("fastapi")).toBe("Python");
    expect(sdkLanguage("Express")).toBe("Node.js");
    expect(sdkLanguage("spring-boot")).toBe("Java");
    expect(sdkLanguage("aiohttp")).toBe("Python");
    expect(sdkLanguage("")).toBe("");
    expect(sdkLanguage("rails")).toBe("");
  });
});

describe("appSdkText", () => {
  it("shows the language and version of the newest report", () => {
    const reports = [report({ sdk_version: "0.4.0", received_at: "2026-12-01T00:00:00Z" }), report({ sdk_version: "0.5.0" })];
    expect(appSdkText(reports)).toBe("Python 0.5.0");
    expect(appSdkText([report({ framework: "express", sdk_version: "0.4.2" })])).toBe("Node.js 0.4.2");
  });

  it("falls back when parts are missing", () => {
    expect(appSdkText([report({ framework: "rails" })])).toBe("SDK 0.5.0");
    expect(appSdkText([report({ sdk_version: "" })])).toBe("Python");
    expect(appSdkText([report({ framework: "", sdk_version: "" })])).toBe(NO_VALUE);
    expect(appSdkText([])).toBe(NO_VALUE);
    expect(appSdkText(null)).toBe(NO_VALUE);
  });
});

describe("appEnvironmentsText", () => {
  it("lists each environment once", () => {
    expect(appEnvironmentsText([report({}), report({ environment: "staging" }), report({})])).toBe("production, staging");
    expect(appEnvironmentsText([])).toBe(NO_VALUE);
    expect(appEnvironmentsText(null)).toBe(NO_VALUE);
  });
});

describe("lastSeenShort", () => {
  const now = Date.parse("2026-12-28T12:00:00Z");
  it("is short and relative", () => {
    expect(lastSeenShort("2026-12-28T11:59:30Z", now)).toBe("Just now");
    expect(lastSeenShort("2026-12-28T11:59:00Z", now)).toBe("1 min ago");
    expect(lastSeenShort("2026-12-28T10:00:00Z", now)).toBe("2 h ago");
    expect(lastSeenShort("2026-12-27T12:00:00Z", now)).toBe("1 day ago");
    expect(lastSeenShort(null, now)).toBe("No data yet");
  });
});

describe("removeExplainer", () => {
  it("says what removing does", () => {
    expect(removeExplainer({ slug: "checkout-api" })).toContain("data an SDK sends as checkout-api is rejected");
  });
});
