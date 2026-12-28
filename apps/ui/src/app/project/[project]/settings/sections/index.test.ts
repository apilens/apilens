import { describe, expect, it } from "vitest";
import { PROJECT_SECTIONS } from "@/lib/project-settings";
import { SECTION_CONTENT } from ".";

describe("SECTION_CONTENT", () => {
  it("has content for every listed section, and nothing else", () => {
    expect(Object.keys(SECTION_CONTENT).sort()).toEqual(PROJECT_SECTIONS.map((s) => s.slug).sort());
  });
});
