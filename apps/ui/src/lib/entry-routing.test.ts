// Every row of the Entry routing table (Figma 115:26539, "H · Routing: back, forward, refresh,
// next and tabs"), checked through the gate and the route helpers the pages use.
import { describe, expect, it, vi } from "vitest";
import { alreadySignedInTarget } from "./already-signed-in";
import { type GateRequest, decide } from "./auth-gate";
import { ENTRY_DRAFT_TTL_MS, readEntryDraft, writeEntryDraft } from "./entry-draft";
import { entryHref, prefillEmail } from "./entry-links";
import { startEmail, withRetryAfter } from "./email-start";
import { fitsMaskedEmail, readRememberedAccounts, rememberAccount } from "./remembered-account";
import { safeNext } from "./safe-next";
import { signInLayout } from "./sign-in-layout";
import { signInNotice, withoutNoticeParams } from "./sign-in-notice";
import type { SessionPayload } from "./session-edge";

const NOW = 1_800_000_000;
const SESSION: SessionPayload = { access: "a", refresh: "r", exp: NOW + 900, remember: true, uid: "u1" };
const out = (pathname: string, search = ""): GateRequest => ({ pathname, search, session: null, nowSeconds: NOW, dev: false });
const inside = (pathname: string, search = ""): GateRequest => ({ ...out(pathname, search), session: SESSION });

function memory() {
  const m = new Map<string, string>();
  return { m, getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) };
}
const blocked = {
  getItem: (): string | null => {
    throw new DOMException("denied", "SecurityError");
  },
  setItem: () => {
    throw new DOMException("denied", "SecurityError");
  },
  removeItem: () => {
    throw new DOMException("denied", "SecurityError");
  },
};
const sent = (next: string) =>
  vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ ok: true, next, retry_after: 30 }), { status: 200, headers: { "Content-Type": "application/json" } }));

describe("Entry routing table (115:26539)", () => {
  it("Back from Verify: sign in again with the address typed before Continue kept (G8)", () => {
    const tab = memory();
    writeEntryDraft("neel@acme.dev", tab, 1_000);
    expect(readEntryDraft(tab, 1_000 + 5_000)).toBe("neel@acme.dev");
    // Verify's Change link does the same through the URL, keeping next.
    expect(entryHref("/sign-in", { email: "neel@acme.dev", next: "/acme/endpoints" })).toBe("/sign-in?email=neel%40acme.dev&next=%2Facme%2Fendpoints");
    expect(prefillEmail("neel@acme.dev")).toBe("neel@acme.dev");
  });

  it("Forward to /verify after going Back: the code page for that address, wait from retry_after", async () => {
    const res = await startEmail({ email: "neel@acme.dev", intent: "signin" }, sent("/verify?flow=signin&email=neel%40acme.dev"));
    expect(res).toEqual({ kind: "sent", next: "/verify?flow=signin&email=neel%40acme.dev&retry_after=30", retryAfter: 30 });
    expect(withRetryAfter("/verify?email=a%40b.io", 12)).toBe("/verify?email=a%40b.io&retry_after=12");
    // The address is in the URL, so the gate lets the page open again.
    expect(decide(out("/verify", "?flow=signin&email=neel%40acme.dev&retry_after=30"))).toEqual({ action: "next", refresh: false });
  });

  it("Refresh /sign-in with ?reason= or ?error=: the notice shows again; dismiss cleans the URL", () => {
    expect(signInNotice({ reason: "session_expired" })?.code).toBe("session_expired");
    expect(signInNotice({ error: "oauth_denied" })?.code).toBe("oauth_denied");
    expect(withoutNoticeParams("/sign-in?reason=signed_out&next=%2Facme")).toBe("/sign-in?next=%2Facme");
    expect(signInNotice({})).toBeNull();
  });

  it("Unknown or existing address on Sign in: the same answer, a code and Verify", async () => {
    for (const email of ["known@acme.dev", "nobody@acme.dev"]) {
      const res = await startEmail({ email, intent: "signin" }, sent(`/verify?flow=signin&email=${encodeURIComponent(email)}`));
      expect(res.kind).toBe("sent");
    }
  });

  it("Deep link while signed out: /sign-in?next=<path>, and next survives to the landing", () => {
    expect(decide(out("/acme/endpoints", "?range=24h"))).toEqual({
      action: "redirect",
      location: `/sign-in?next=${encodeURIComponent("/acme/endpoints?range=24h")}`,
    });
    expect(alreadySignedInTarget("/acme/endpoints?range=24h", "/onboarding/welcome")).toBe("/acme/endpoints?range=24h");
  });

  it("next pointing off-site is dropped by safeNext", () => {
    for (const bad of ["//evil.example", "https://evil.example", "/\\evil.example", "/a\tb", `/${"a".repeat(600)}`]) {
      expect(safeNext(bad, "")).toBe("");
    }
    expect(decide(inside("/sign-in", `?${new URLSearchParams({ next: "//evil.example" })}`))).toEqual({ action: "redirect", location: "/" });
  });

  it("Open /sign-in, /sign-up or /sign-in-sso while signed in: on to next unless it is an auth page, else the landing", () => {
    for (const p of ["/sign-in", "/sign-up", "/sign-in-sso"]) {
      expect(decide(inside(p, "?next=%2Facme"))).toEqual({ action: "redirect", location: "/acme" });
    }
    expect(alreadySignedInTarget("/acme", "/onboarding/welcome")).toBe("/acme");
    expect(alreadySignedInTarget("/verify?email=x", "/acme/endpoints")).toBe("/acme/endpoints");
    expect(alreadySignedInTarget(undefined, "/onboarding/welcome")).toBe("/onboarding/welcome");
  });

  it("Back into Sign in after signing in: guest-only pages bounce to next or /", () => {
    expect(decide(inside("/sign-in"))).toEqual({ action: "redirect", location: "/" });
    expect(decide(inside("/verify", "?email=a%40b.io&next=%2Facme"))).toEqual({ action: "redirect", location: "/acme" });
  });

  it("/ while signed out: /sign-in without next", () => {
    expect(decide(out("/"))).toEqual({ action: "redirect", location: "/sign-in" });
  });

  it("/onboarding/* while signed out: /sign-up?next=/onboarding/welcome", () => {
    expect(decide(out("/onboarding/name"))).toEqual({ action: "redirect", location: `/sign-up?next=${encodeURIComponent("/onboarding/welcome")}` });
  });

  it("/verify with no email and no link: back to /sign-in, keeping next", () => {
    expect(decide(out("/verify", "?next=%2Facme"))).toEqual({ action: "redirect", location: `/sign-in?next=${encodeURIComponent("/acme")}` });
    expect(decide(out("/verify"))).toEqual({ action: "redirect", location: "/sign-in" });
  });

  it("Remembered account that no longer exists: picking it still sends a code (no leak)", async () => {
    const device = memory();
    rememberAccount("gone@acme.dev", "email", 1, device);
    const [account] = readRememberedAccounts(device);
    const res = await startEmail({ email: account.email, intent: "signin" }, sent("/verify?flow=signin&email=gone%40acme.dev"));
    expect(res.kind).toBe("sent");
  });

  it("Second tab still on Sign in after the first tab signed in: its next navigation bounces to the app", () => {
    expect(decide(inside("/sign-in", "?next=%2Facme%2Fendpoints"))).toEqual({ action: "redirect", location: "/acme/endpoints" });
    // Submitting the form there is a POST, which runs (and signs in the same way).
    expect(decide({ ...inside("/sign-in"), method: "POST" })).toEqual({ action: "next", refresh: false });
  });

  it("Private window or blocked storage: no chooser and no kept draft, the plain email field", () => {
    expect(readRememberedAccounts(blocked)).toEqual([]);
    expect(readEntryDraft(blocked)).toBe("");
    expect(readEntryDraft(memory(), Date.now() + ENTRY_DRAFT_TTL_MS)).toBe("");
  });

  it("Arriving from an invitation: a remembered account shows only if it can be the invitee", () => {
    expect(fitsMaskedEmail("neel@acme.dev", "n•••@acme.dev")).toBe(true);
    expect(fitsMaskedEmail("amit@acme.dev", "n•••@acme.dev")).toBe(false);
    expect(fitsMaskedEmail("neel@globex.io", "n•••@acme.dev")).toBe(false);
  });

  it("Existing address on Sign up: account_exists, then sign in with the email kept (G7 → G8)", async () => {
    const fetcher = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ ok: false, code: "account_exists" }), { status: 409 }));
    expect(await startEmail({ email: "neel@acme.dev", intent: "signup", firstName: "Neel" }, fetcher)).toEqual({ kind: "error", code: "account_exists" });
    expect(entryHref("/sign-in", { email: "neel@acme.dev", next: "/invite/t0k" })).toBe("/sign-in?email=neel%40acme.dev&next=%2Finvite%2Ft0k");
  });

  it("Design vs code: names on sign up, Google below or, SSO only for a domain that has it", () => {
    expect(signInLayout({ mode: "signup", google: true, passkeyAutofill: false, sso: null })).toMatchObject({ primary: "Create account", google: true });
    expect(signInLayout({ google: true, passkeyAutofill: true, sso: null })).toMatchObject({ primary: "Continue", google: true });
    expect(signInLayout({ google: true, passkeyAutofill: true, sso: { enforced: false } })).toMatchObject({ primary: "Continue with SSO", google: false });
  });
});
