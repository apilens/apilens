import { describe, expect, it } from "vitest";
import {
  PASSKEY_OFFER_KEY,
  PASSKEY_OFFER_SNOOZE_MS,
  continueLabel,
  markOfferShown,
  offerHref,
  offerShownAt,
  shouldOfferPasskey,
} from "./passkey-offer";

function memory() {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
  };
}

const NOW = Date.UTC(2026, 11, 10);

describe("shouldOfferPasskey (K10)", () => {
  it("offers once to an account this device signs in to by code", () => {
    expect(shouldOfferPasskey({ supported: true, remembered: { method: "email" }, shownAt: null, now: NOW })).toBe(true);
    expect(shouldOfferPasskey({ supported: true, remembered: null, shownAt: null, now: NOW })).toBe(true);
  });

  it("never without WebAuthn, nor when this device already has the account's passkey", () => {
    expect(shouldOfferPasskey({ supported: false, remembered: null, shownAt: null, now: NOW })).toBe(false);
    expect(shouldOfferPasskey({ supported: true, remembered: { method: "passkey" }, shownAt: null, now: NOW })).toBe(false);
  });

  it("shown once: not again for 30 days, then once more", () => {
    const store = memory();
    expect(offerShownAt("neel@acme.dev", store)).toBeNull();
    markOfferShown("Neel@Acme.dev", NOW, store);
    const shownAt = offerShownAt("neel@acme.dev", store);
    expect(shownAt).toBe(NOW);
    expect(shouldOfferPasskey({ supported: true, remembered: { method: "email" }, shownAt, now: NOW + 1000 })).toBe(false);
    expect(shouldOfferPasskey({ supported: true, remembered: { method: "email" }, shownAt, now: NOW + PASSKEY_OFFER_SNOOZE_MS - 1 })).toBe(false);
    expect(shouldOfferPasskey({ supported: true, remembered: { method: "email" }, shownAt, now: NOW + PASSKEY_OFFER_SNOOZE_MS })).toBe(true);
  });

  it("remembers each account apart and survives junk or blocked storage", () => {
    const store = memory();
    markOfferShown("neel@acme.dev", NOW, store);
    markOfferShown("amit@acme.dev", NOW + 5, store);
    expect(offerShownAt("neel@acme.dev", store)).toBe(NOW);
    expect(offerShownAt("amit@acme.dev", store)).toBe(NOW + 5);
    store.data.set(PASSKEY_OFFER_KEY, "not json");
    expect(offerShownAt("neel@acme.dev", store)).toBeNull();
    expect(offerShownAt("neel@acme.dev", null)).toBeNull();
    expect(() => markOfferShown("neel@acme.dev", NOW, null)).not.toThrow();
  });
});

describe("offer page", () => {
  it("continues to next", () => {
    expect(offerHref("/acme?tab=keys")).toBe("/passkey-offer?next=%2Facme%3Ftab%3Dkeys");
  });

  it("names the one organization on the way on (K12, K13)", () => {
    expect(continueLabel([{ name: "Acme" }])).toBe("Continue to Acme");
    expect(continueLabel([])).toBe("Continue to APILens");
    expect(continueLabel([{ name: "Acme" }, { name: "Beta" }])).toBe("Continue to APILens");
  });
});
