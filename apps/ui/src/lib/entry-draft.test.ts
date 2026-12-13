import { describe, expect, it } from "vitest";
import { ENTRY_DRAFT_KEY, ENTRY_DRAFT_TTL_MS, readEntryDraft, writeEntryDraft } from "./entry-draft";

function memory() {
  const m = new Map<string, string>();
  return { m, getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
}

describe("entry draft", () => {
  it("keeps the typed address for Back from Verify (G8)", () => {
    const s = memory();
    writeEntryDraft("neel@acme.dev", s, 1_000);
    expect(readEntryDraft(s, 1_000 + 60_000)).toBe("neel@acme.dev");
  });

  it("drops it once the code it asked for could no longer be used", () => {
    const s = memory();
    writeEntryDraft("neel@acme.dev", s, 1_000);
    expect(readEntryDraft(s, 1_000 + ENTRY_DRAFT_TTL_MS + 1)).toBe("");
  });

  it("reads junk, an older build's bare string and blocked storage as nothing", () => {
    const s = memory();
    s.m.set(ENTRY_DRAFT_KEY, "neel@acme.dev");
    expect(readEntryDraft(s)).toBe("");
    s.m.set(ENTRY_DRAFT_KEY, '{"email":1,"at":1}');
    expect(readEntryDraft(s)).toBe("");
    const blocked = {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("denied");
      },
    };
    expect(readEntryDraft(blocked)).toBe("");
    expect(() => writeEntryDraft("x@y.io", blocked)).not.toThrow();
    expect(readEntryDraft(null)).toBe("");
  });
});
