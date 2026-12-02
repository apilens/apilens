import { describe, expect, it } from "vitest";
import {
  aiPricingHref,
  checkPriceDraft,
  fromText,
  isDay,
  newPriceDraft,
  priceDraftOf,
  priceText,
  pricingError,
  rateText,
  scopeText,
} from "./ai-pricing";
import type { LlmPriceOverride } from "./identity";

const OVERRIDE: LlmPriceOverride = {
  id: "o1",
  provider: "selfhosted",
  model: "acme-7b",
  operation: "",
  kind: "price",
  discount_pct: null,
  rates: { input: 0.5, output: 1, reasoning: 2 },
  effective_from: "2026-09-01",
  note: "GPU estimate",
  created_by: null,
  created_at: "2026-12-01T00:00:00Z",
  updated_at: "2026-12-01T00:00:00Z",
};

describe("AI pricing links", () => {
  it("opens the form prefilled from Set price, and plain otherwise", () => {
    expect(aiPricingHref("shop")).toBe("/project/shop/settings/ai-pricing");
    expect(aiPricingHref("shop", { provider: "selfhosted", model: "acme/7b" })).toBe("/project/shop/settings/ai-pricing?provider=selfhosted&model=acme%2F7b#ap-form");
  });
});

describe("price drafts", () => {
  it("starts a price when Set price names a model, else a discount", () => {
    const set = newPriceDraft({ provider: " SelfHosted ", model: "Acme-7B" });
    expect([set.kind, set.provider, set.model]).toEqual(["price", "selfhosted", "acme-7b"]);
    expect(newPriceDraft().kind).toBe("discount");
    expect(newPriceDraft({ provider: "anthropic" }).kind).toBe("discount");
  });

  it("builds a discount body", () => {
    const d = { ...newPriceDraft({ provider: "Anthropic" }), discount_pct: "18", effective_from: "2026-09-01", note: " contract " };
    expect(checkPriceDraft(d)).toEqual({ ok: true, body: { provider: "anthropic", kind: "discount", discount_pct: 18, effective_from: "2026-09-01", note: "contract" } });
    for (const pct of ["", "0", "-5", "101", "abc"]) {
      const r = checkPriceDraft({ ...d, discount_pct: pct });
      expect(r.ok === false && r.errors.discount_pct).toBeTruthy();
    }
    expect(checkPriceDraft({ ...d, discount_pct: "100" }).ok).toBe(true);
  });

  it("builds a price body with only the rates typed", () => {
    const d = newPriceDraft({ provider: "selfhosted", model: "acme-7b" });
    d.rates.input = "0.5";
    d.rates.output = "1";
    d.operation = "chat";
    expect(checkPriceDraft(d)).toEqual({ ok: true, body: { provider: "selfhosted", model: "acme-7b", operation: "chat", kind: "price", rates: { input: 0.5, output: 1 } } });
  });

  it("says what to fix", () => {
    const empty = checkPriceDraft({ ...newPriceDraft(), kind: "price" });
    expect(empty.ok).toBe(false);
    if (!empty.ok) {
      expect(empty.errors.provider).toBeTruthy();
      expect(empty.errors.model).toMatch(/needs a model/);
      expect(empty.errors.rates).toMatch(/at least one rate/);
    }
    const d = newPriceDraft({ provider: "x", model: "m" });
    d.rates.input = "-1";
    d.effective_from = "2026-02-30";
    const bad = checkPriceDraft(d);
    expect(bad.ok === false && bad.errors.input).toBeTruthy();
    expect(bad.ok === false && bad.errors.effective_from).toBeTruthy();
    expect(bad.ok === false && bad.errors.rates).toBeUndefined();
  });

  it("round-trips a saved override", () => {
    const d = priceDraftOf(OVERRIDE);
    expect(d.rates.input).toBe("0.5");
    expect(d.rates.cache_read).toBe("");
    const r = checkPriceDraft(d);
    expect(r.ok && r.body).toEqual({
      provider: "selfhosted",
      model: "acme-7b",
      kind: "price",
      rates: { input: 0.5, output: 1, reasoning: 2 },
      effective_from: "2026-09-01",
      note: "GPU estimate",
    });
  });
});

describe("price text", () => {
  it("writes rates without float noise", () => {
    expect(rateText(2.5)).toBe("$2.50");
    expect(rateText(0.15)).toBe("$0.15");
    expect(rateText(0.0375)).toBe("$0.0375");
    expect(rateText(0)).toBe("$0");
    expect(rateText(1250)).toBe("$1,250.00");
  });

  it("says what an override charges and applies to", () => {
    expect(priceText(OVERRIDE)).toBe("$0.50 in · $1.00 out per 1M tokens (+1 more)");
    expect(priceText({ kind: "discount", discount_pct: 18, rates: undefined })).toBe("18% off list price");
    expect(priceText({ kind: "discount", discount_pct: 100, rates: undefined })).toBe("Free (100% off list price)");
    expect(priceText({ kind: "price", discount_pct: null, rates: { units: { image: 0.01 } } })).toBe("Own price (+1 more)");
    expect(scopeText(OVERRIDE)).toBe("selfhosted · acme-7b");
    expect(scopeText({ provider: "anthropic", model: "", operation: "embeddings" })).toBe("anthropic · every model · embeddings");
  });

  it("says when an override starts", () => {
    expect(fromText("2026-09-01")).toBe("From 1 Sep 2026");
    expect(fromText(null)).toBe("All history");
    expect(isDay("2026-02-29")).toBe(false);
    expect(isDay("2028-02-29")).toBe(true);
  });

  it("explains refusals", () => {
    expect(pricingError("conflict")).toMatch(/already has an override/);
    expect(pricingError("forbidden")).toMatch(/project admins/);
    expect(pricingError("invalid_request", "a price needs a model.")).toBe("Not accepted: a price needs a model.");
  });
});
