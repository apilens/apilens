import { describe, expect, it } from "vitest";
import { KEY_PLACEHOLDER, snippetsFor } from "./install";
import { SDK_LANGUAGES, frameworkGuides, lastDataLine, reportedSdk, sdkDocs, setupSnippets, tracingDocsUrl } from "./sdk-setup";

const INGEST = "https://ingest.example.com";

describe("SDK_LANGUAGES", () => {
  it("lists the languages with an APILens SDK, in onboarding's order", () => {
    expect(SDK_LANGUAGES.map((l) => l.id)).toEqual(["python", "node", "java"]);
  });
});

describe("setupSnippets", () => {
  it("is onboarding's SDK snippets, minimal, with the key and app name placeholders, never the project slug", () => {
    for (const l of SDK_LANGUAGES) {
      const got = setupSnippets(l.id, "shop", INGEST);
      expect(got).toEqual(snippetsFor({ language: l.id, appId: "your-app-name", ingestUrl: INGEST, posture: "metadata", minimal: true }));
      expect(got.map((s) => s.id)).toEqual(["install", "env", "code"]);
      const all = got.map((s) => s.code).join("\n");
      expect(all).toContain(`export APILENS_API_KEY=${KEY_PLACEHOLDER}`);
      expect(all).toContain(`${INGEST}/v1`);
      expect(all).toContain("your-app-name");
      expect(all).not.toContain("shop");
      // Capture tuning lives on the Capture and Privacy pages, not in the setup snippet.
      expect(all).not.toMatch(/capture[_-]?profile|captureProfile|redact/i);
    }
  });

  it("is empty for a language without an SDK", () => {
    expect(setupSnippets("go", "shop", INGEST)).toEqual([]);
  });
});

describe("sdkDocs", () => {
  it("points each SDK at its setup guide", () => {
    expect(sdkDocs("https://apilens.ai/docs/", "python")).toEqual({ href: "https://apilens.ai/docs/setup-guides/fastapi", framework: "FastAPI" });
    expect(sdkDocs("https://apilens.ai/docs", "node")?.href).toBe("https://apilens.ai/docs/setup-guides/express");
    expect(sdkDocs("https://apilens.ai/docs", "java")?.href).toBe("https://apilens.ai/docs/setup-guides/spring-mvc");
    expect(sdkDocs("https://apilens.ai/docs", "go")).toBeUndefined();
  });
});

describe("tracingDocsUrl", () => {
  it("points at the SDK tracing guide, with or without a trailing slash on the docs origin", () => {
    expect(tracingDocsUrl("https://docs.apilens.ai")).toBe("https://docs.apilens.ai/sdk-reference/tracing");
    expect(tracingDocsUrl("https://docs.apilens.ai/")).toBe("https://docs.apilens.ai/sdk-reference/tracing");
    expect(tracingDocsUrl("https://docs.example.com/apilens//")).toBe("https://docs.example.com/apilens/sdk-reference/tracing");
  });
});

describe("reportedSdk", () => {
  it("joins what the SDK reported, or says it is unknown", () => {
    expect(reportedSdk({ framework: "fastapi", framework_version: "0.115", runtime_version: "Python 3.13", sdk_version: "0.4.0" })).toBe(
      "fastapi 0.115 · Python 3.13 · SDK 0.4.0",
    );
    expect(reportedSdk({ framework: "", framework_version: "", runtime_version: "", sdk_version: "" })).toBe("Unknown SDK");
  });
});

describe("lastDataLine", () => {
  const ago = () => "2m ago";
  it("says when data last arrived, that none has, or that it could not check", () => {
    expect(lastDataLine({ received: true, first_at: "x", last_at: "2026-11-13T10:00:00Z", count_1h: 3 }, ago)).toBe("Last data received 2m ago.");
    expect(lastDataLine({ received: false, first_at: null, last_at: null, count_1h: 0 }, ago)).toBe("No data received yet.");
    expect(lastDataLine(null, ago)).toMatch(/^Couldn’t check/);
  });
});

describe("frameworkGuides", () => {
  it("lists each language's framework guides, then Other frameworks", () => {
    const py = frameworkGuides("https://docs.apilens.ai/", "python");
    expect(py[0]).toEqual({ label: "FastAPI", href: "https://docs.apilens.ai/setup-guides/fastapi" });
    expect(py.map((g) => g.label)).toEqual(["FastAPI", "Django", "Flask", "Starlette", "Litestar", "BlackSheep", "Other frameworks"]);
    expect(frameworkGuides("https://docs.apilens.ai", "java").map((g) => g.label)).toEqual(["Spring MVC", "Spring WebFlux", "Other frameworks"]);
    expect(frameworkGuides("https://docs.apilens.ai", "go")).toEqual([]);
  });
});
