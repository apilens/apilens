"use client";

import { useRouter } from "next/navigation";
import { type FormEvent, type Ref, useEffect, useRef, useState, useTransition } from "react";
import { deletePriceOverride, savePriceOverride, searchPriceCatalog } from "@/app/project/[project]/settings/ai-pricing-actions";
import {
  BUCKETS,
  MAX_MODEL,
  MAX_NOTE,
  MAX_PROVIDER,
  OPERATIONS,
  type PriceDraft,
  type PriceErrors,
  checkPriceDraft,
  fromText,
  newPriceDraft,
  priceDraftOf,
  priceText,
  rateText,
  scopeText,
} from "@/lib/ai-pricing";
import { PROJECT_SETTINGS } from "@/lib/data";
import type { LlmPriceOverride, PriceCatalog } from "@/lib/identity";
import { useCan } from "@/lib/permissions";
import { ObIcon } from "../onboarding/ob";
import { PageHeader } from "../page-header";
import "../org-settings/org-settings.css";
import "../security/security.css";
import "./capture.css";
import "./ai-pricing.css";

/** What the page loaded: the overrides (null when the API could not answer) and a "Set price" prefill. */
export interface AiPricingLoad {
  overrides: LlmPriceOverride[] | null;
  prefill: { provider: string; model: string };
}

type Status = { tone: "ok" | "err"; text: string } | null;

/** Providers the SDKs report, offered while typing one. */
const PROVIDERS = ["openai", "anthropic", "gemini", "vertex_ai", "bedrock", "azure", "mistral", "openrouter", "litellm", "selfhosted"];

/**
 * `/project/<project>/settings/ai-pricing` (ADR 0011, P9.1): the project's own LLM prices. A
 * discount takes a percent off the list price (a negotiated rate, credits, a free tier); a price
 * sets per-bucket rates, which also price custom and self-hosted models the catalog does not know.
 * Each applies from a UTC day, at read time, everywhere a cost is shown, past calls included.
 * "Set price" on the AI view lands here with the add form open on the unpriced model. Project
 * admins edit; everyone else sees the same list read-only and can search the catalog.
 */
export function AiPricing({ project, load }: { project: string; load: AiPricingLoad }) {
  const manage = useCan("capture.manage").allowed;
  const [editing, setEditing] = useState<LlmPriceOverride | null>(null);
  const [draft, setDraft] = useState<PriceDraft>(() => newPriceDraft(load.prefill));
  // Kept here, outside the keyed form: finishing an edit remounts the form, and "Saved" must stay.
  const [status, setStatus] = useState<Status>(null);
  const formRef = useRef<HTMLFormElement>(null);

  const startEdit = (o: LlmPriceOverride) => {
    setEditing(o);
    setDraft(priceDraftOf(o));
    setStatus(null);
    formRef.current?.scrollIntoView({ block: "start", behavior: "smooth" });
  };
  const startFrom = (d: PriceDraft) => {
    setEditing(null);
    setDraft(d);
    setStatus(null);
    formRef.current?.scrollIntoView({ block: "start", behavior: "smooth" });
  };

  return (
    <div className="page page--measure os cps ap">
      <PageHeader title={PROJECT_SETTINGS.label} lead={PROJECT_SETTINGS.lead} section="AI pricing" className="os-head">
        <p className="ap-lede">
          LLM calls are priced when you read them, at the list price of a catalog that ships with APILens, unless a price of your own applies. Changes here reprice every
          surface at once, past calls included. Prices are in USD.
        </p>
      </PageHeader>

      {manage ? null : (
        <p className="os-note">
          <ObIcon name="lock" />
          <span>You can see these prices. Only project admins can change them.</span>
        </p>
      )}

      <section className="os-card" aria-labelledby="ap-list">
        <div className="os-card__head">
          <h2 id="ap-list">Your prices</h2>
          <p>Discounts off the list price and prices of your own. The most specific one applies: a model before every model of its provider, then the latest start day.</p>
        </div>
        <div className="os-card__body">
          {load.overrides === null ? (
            <p className="pk-load-err" role="alert">
              Couldn’t load this project’s AI prices. Reload the page to try again.
            </p>
          ) : load.overrides.length === 0 ? (
            <p className="cps-empty">No prices of your own yet: every call is priced at its list price, and models the catalog does not know show as unpriced.</p>
          ) : (
            <ul className="ap-rows">
              {load.overrides.map((o) => (
                <OverrideRow key={o.id} project={project} override={o} manage={manage} editing={editing?.id === o.id} onEdit={() => startEdit(o)} />
              ))}
            </ul>
          )}
        </div>
      </section>

      {manage ? (
        <PriceForm
          key={editing?.id ?? "new"}
          ref={formRef}
          project={project}
          editing={editing}
          draft={draft}
          setDraft={setDraft}
          status={status}
          setStatus={setStatus}
          focusOnMount={Boolean(load.prefill.model)}
          onDone={() => {
            setEditing(null);
            setDraft(newPriceDraft());
          }}
        />
      ) : null}

      <CatalogSearch project={project} manage={manage} initial={load.prefill.model} onUse={startFrom} />
    </div>
  );
}

function OverrideRow({ project, override: o, manage, editing, onEdit }: { project: string; override: LlmPriceOverride; manage: boolean; editing: boolean; onEdit: () => void }) {
  const router = useRouter();
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const remove = () =>
    start(async () => {
      const result = await deletePriceOverride(project, o.id);
      if (!result.ok) {
        setError(result.error);
        return;
      }
      router.refresh();
    });
  return (
    <li className={`ap-row${editing ? " is-editing" : ""}`}>
      <div className="ap-row__main">
        <p className="ap-row__scope">
          <code>{scopeText(o)}</code>
          <span className={`ap-kind ap-kind--${o.kind}`}>{o.kind === "discount" ? "Discount" : "Own price"}</span>
        </p>
        <p className="ap-row__price">{priceText(o)}</p>
        <p className="ap-row__meta">
          {fromText(o.effective_from)}
          {o.note ? <> · {o.note}</> : null}
        </p>
        {error ? (
          <p className="ob-err" role="alert">
            {error}
          </p>
        ) : null}
      </div>
      {manage ? (
        confirming ? (
          <span className="ap-confirm">
            <span>Remove? Calls go back to their list price.</span>
            <button type="button" className="ah-btn ah-btn--ghost ah-btn--sm" onClick={() => setConfirming(false)} disabled={pending}>
              Cancel
            </button>
            <button type="button" className={`ah-btn ah-btn--sm os-btn-danger${pending ? " is-loading" : ""}`} onClick={remove} disabled={pending}>
              Remove
            </button>
          </span>
        ) : (
          <span className="ap-actions">
            <button type="button" className="ah-btn ah-btn--ghost ah-btn--sm" onClick={onEdit} aria-label={`Edit: ${scopeText(o)}`}>
              Edit
            </button>
            <button type="button" className="ah-btn ah-btn--ghost ah-btn--sm" onClick={() => setConfirming(true)} aria-label={`Remove: ${scopeText(o)}`}>
              Remove
            </button>
          </span>
        )
      ) : null}
    </li>
  );
}

interface PriceFormProps {
  project: string;
  editing: LlmPriceOverride | null;
  draft: PriceDraft;
  setDraft: (d: PriceDraft) => void;
  status: Status;
  setStatus: (s: Status) => void;
  focusOnMount: boolean;
  onDone: () => void;
  ref: Ref<HTMLFormElement>;
}

function PriceForm({ project, editing, draft, setDraft, status, setStatus, focusOnMount, onDone, ref }: PriceFormProps) {
  const router = useRouter();
  const [errors, setErrors] = useState<PriceErrors>({});
  const [pending, start] = useTransition();

  // biome-ignore lint/correctness/useExhaustiveDependencies: only on the first mount, when a "Set price" link opened the form on a model.
  useEffect(() => {
    if (focusOnMount) document.getElementById(draft.model ? "ap-rate-input" : "ap-provider")?.focus();
  }, []);

  const edit = (patch: Partial<PriceDraft>) => {
    setDraft({ ...draft, ...patch });
    setErrors({});
    setStatus(null);
  };
  const editRate = (key: (typeof BUCKETS)[number]["key"], v: string) => edit({ rates: { ...draft.rates, [key]: v } });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (pending) return;
    const checked = checkPriceDraft(draft);
    if (!checked.ok) {
      setErrors(checked.errors);
      setStatus({ tone: "err", text: "Fix the highlighted fields to save." });
      return;
    }
    start(async () => {
      const result = await savePriceOverride(project, editing?.id ?? null, draft);
      if (!result.ok) {
        setStatus({ tone: "err", text: result.error });
        return;
      }
      setStatus({ tone: "ok", text: `Saved. Costs of ${scopeText(result.override)} now use it.` });
      onDone();
      router.refresh();
    });
  };

  const bad = (f: keyof PriceErrors) => (errors[f] ? " bad" : "");
  const err = (f: keyof PriceErrors, id: string) =>
    errors[f] ? (
      <p id={`${id}-err`} className="ob-err">
        {errors[f]}
      </p>
    ) : null;

  return (
    <form id="ap-form" ref={ref} className="os-card ap-form" onSubmit={submit} aria-labelledby="ap-form-title" noValidate>
      <div className="os-card__head">
        <h2 id="ap-form-title">{editing ? "Change a price" : "Add a price"}</h2>
        <p>
          Use the provider and model names the SDK reports, as the AI view lists them. A price applies to the model that answered a call and to its dated snapshots (a
          discount to every snapshot; a price only to snapshots without a list price of their own), never to another model the app asked for. A model the catalog does not
          know, such as a self-hosted one, needs a price of your own.
        </p>
      </div>
      <div className="os-card__body">
        <div className="ap-grid">
          <div className="ob-f">
            <label className="ob-l" htmlFor="ap-provider">
              Provider
            </label>
            <div className={`ob-in${bad("provider")}`}>
              <input
                id="ap-provider"
                value={draft.provider}
                list="ap-providers"
                maxLength={MAX_PROVIDER}
                autoComplete="off"
                spellCheck={false}
                placeholder="anthropic"
                aria-invalid={Boolean(errors.provider)}
                aria-describedby={errors.provider ? "ap-provider-err" : undefined}
                disabled={pending}
                onChange={(e) => edit({ provider: e.target.value })}
              />
              <datalist id="ap-providers">
                {PROVIDERS.map((p) => (
                  <option key={p} value={p} />
                ))}
              </datalist>
            </div>
            {err("provider", "ap-provider")}
          </div>
          <div className="ob-f">
            <label className="ob-l" htmlFor="ap-model">
              Model <small>{draft.kind === "discount" ? "empty for every model" : "required"}</small>
            </label>
            <div className={`ob-in${bad("model")}`}>
              <input
                id="ap-model"
                value={draft.model}
                maxLength={MAX_MODEL}
                autoComplete="off"
                spellCheck={false}
                placeholder={draft.kind === "discount" ? "every model" : "acme-llm-7b"}
                aria-invalid={Boolean(errors.model)}
                aria-describedby={errors.model ? "ap-model-err" : undefined}
                disabled={pending}
                onChange={(e) => edit({ model: e.target.value })}
              />
            </div>
            {err("model", "ap-model")}
          </div>
          <div className="ob-f">
            <label className="ob-l" htmlFor="ap-operation">
              Operation
            </label>
            <div className="ob-in">
              <select id="ap-operation" value={draft.operation} disabled={pending} onChange={(e) => edit({ operation: e.target.value })}>
                {OPERATIONS.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </select>
            </div>
          </div>
          <div className="ob-f">
            <label className="ob-l" htmlFor="ap-from">
              Applies from <small>UTC day, empty for all history</small>
            </label>
            <div className={`ob-in${bad("effective_from")}`}>
              <input
                id="ap-from"
                type="date"
                value={draft.effective_from}
                min="2000-01-01"
                max="2100-12-31"
                aria-invalid={Boolean(errors.effective_from)}
                aria-describedby={errors.effective_from ? "ap-from-err" : undefined}
                disabled={pending}
                onChange={(e) => edit({ effective_from: e.target.value })}
              />
            </div>
            {err("effective_from", "ap-from")}
          </div>
        </div>

        <fieldset className="ap-kinds" disabled={pending}>
          <legend className="ob-l">What it does</legend>
          <label className={`ap-choice${draft.kind === "discount" ? " is-on" : ""}`}>
            <input type="radio" name="ap-kind" value="discount" checked={draft.kind === "discount"} onChange={() => edit({ kind: "discount" })} />
            <span>
              <strong>Discount off the list price</strong>
              <small>A negotiated rate, credits or a free tier. Models without a list price stay unpriced.</small>
            </span>
          </label>
          <label className={`ap-choice${draft.kind === "price" ? " is-on" : ""}`}>
            <input type="radio" name="ap-kind" value="price" checked={draft.kind === "price"} onChange={() => edit({ kind: "price" })} />
            <span>
              <strong>Your own price</strong>
              <small>Per-token rates for one model, such as a self-hosted model at your GPU cost. Replaces its list price bucket by bucket, the same in every tier.</small>
            </span>
          </label>
        </fieldset>

        {draft.kind === "discount" ? (
          <div className="ob-f ap-pct">
            <label className="ob-l" htmlFor="ap-pct">
              Discount
            </label>
            <div className={`ob-in${bad("discount_pct")}`}>
              <input
                id="ap-pct"
                inputMode="decimal"
                value={draft.discount_pct}
                placeholder="18"
                aria-invalid={Boolean(errors.discount_pct)}
                aria-describedby={errors.discount_pct ? "ap-pct-err" : undefined}
                disabled={pending}
                onChange={(e) => edit({ discount_pct: e.target.value })}
              />
              <span className="ap-unit">% off</span>
            </div>
            {err("discount_pct", "ap-pct")}
          </div>
        ) : (
          <fieldset className="ap-rates" disabled={pending} aria-describedby={errors.rates ? "ap-rates-err" : "ap-rates-help"}>
            <legend className="ob-l">
              Rates <small>USD per million tokens</small>
            </legend>
            <p id="ap-rates-help" className="ap-help">
              Fill in what you pay. An empty bucket uses the model’s list price for it; for a model without one, it bills as the hint under it says, and a bucket in use with nothing to fall back to leaves the call unpriced.
            </p>
            <div className="ap-rates__grid">
              {BUCKETS.map((b) => (
                <div key={b.key} className="ap-rate">
                  <label htmlFor={`ap-rate-${b.key}`}>
                    {b.label}
                    {b.fallback ? <small>{b.fallback}</small> : null}
                  </label>
                  <div className={`ob-in${bad(b.key)}`}>
                    <span className="pre">$</span>
                    <input
                      id={`ap-rate-${b.key}`}
                      inputMode="decimal"
                      value={draft.rates[b.key]}
                      placeholder={b.key === "input" || b.key === "output" ? "0.00" : ""}
                      aria-invalid={Boolean(errors[b.key])}
                      aria-describedby={errors[b.key] ? `ap-rate-${b.key}-err` : undefined}
                      onChange={(e) => editRate(b.key, e.target.value)}
                    />
                  </div>
                  {errors[b.key] ? (
                    <p id={`ap-rate-${b.key}-err`} className="ob-err">
                      {errors[b.key]}
                    </p>
                  ) : null}
                </div>
              ))}
            </div>
            {err("rates", "ap-rates")}
          </fieldset>
        )}

        <div className="ob-f">
          <label className="ob-l" htmlFor="ap-note">
            Note <small>optional</small>
          </label>
          <div className={`ob-in${bad("note")}`}>
            <input
              id="ap-note"
              value={draft.note}
              maxLength={MAX_NOTE}
              placeholder="2026 enterprise agreement"
              disabled={pending}
              onChange={(e) => edit({ note: e.target.value })}
            />
          </div>
          {err("note", "ap-note")}
        </div>
      </div>
      <div className="os-card__foot">
        <span className={`os-status${status ? ` ${status.tone}` : ""}`} role="status" aria-live="polite">
          {status?.text ?? ""}
        </span>
        {editing ? (
          <button
            type="button"
            className="ah-btn ah-btn--ghost ah-btn--sm"
            disabled={pending}
            onClick={() => {
              setStatus(null);
              onDone();
            }}
          >
            Cancel
          </button>
        ) : null}
        <button type="submit" className={`ah-btn ah-btn--primary ah-btn--sm${pending ? " is-loading" : ""}`} disabled={pending}>
          {editing ? "Save" : "Add price"}
        </button>
      </div>
    </form>
  );
}

/** The catalog's list prices, searched by provider and model. An admin starts a price from a row. */
function CatalogSearch({ project, manage, initial, onUse }: { project: string; manage: boolean; initial: string; onUse: (d: PriceDraft) => void }) {
  const [q, setQ] = useState("");
  const [result, setResult] = useState<PriceCatalog | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const run = (words: string) =>
    start(async () => {
      const got = await searchPriceCatalog(project, words);
      if (!got.ok) {
        setError(got.error);
        setResult(null);
        return;
      }
      setError(null);
      setResult(got.catalog);
    });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!pending && q.trim()) run(q);
  };
  const use = (m: PriceCatalog["models"][number]) => {
    const d = newPriceDraft({ provider: m.provider, model: m.model });
    for (const b of BUCKETS) {
      const v = m.standard[b.key];
      d.rates[b.key] = v === undefined ? "" : String(Number(v.toFixed(9)));
    }
    d.operation = m.operation === "chat" ? "" : m.operation;
    onUse(d);
  };
  const cell = (v: number | undefined) => (v === undefined ? <span className="tr-muted">none</span> : rateText(v));
  return (
    <section className="os-card" aria-labelledby="ap-catalog">
      <div className="os-card__head">
        <h2 id="ap-catalog">List prices</h2>
        <p>
          The catalog every call is priced from when none of your prices applies, in USD per million tokens.
          {result?.source ? ` From ${result.source}, converted ${result.generated}.` : ""}
        </p>
      </div>
      <div className="os-card__body">
        <form className="ap-search" onSubmit={submit} role="search">
          <div className="ob-in">
            <ObIcon name="search" />
            <input
              aria-label="Search list prices by provider or model"
              value={q}
              placeholder={initial ? `Search, such as ${initial}` : "Search, such as claude sonnet or gpt-4o"}
              spellCheck={false}
              onChange={(e) => setQ(e.target.value)}
            />
          </div>
          <button type="submit" className={`ah-btn ah-btn--ghost ah-btn--sm${pending ? " is-loading" : ""}`} disabled={pending || !q.trim()}>
            Search
          </button>
        </form>
        {error ? (
          <p className="ob-err" role="alert">
            {error}
          </p>
        ) : null}
        {result ? (
          result.models.length === 0 ? (
            <p className="cps-empty">No model in the catalog matches “{q.trim()}”. A model it does not know needs a price of your own.</p>
          ) : (
            <div className="ap-table-wrap">
              <table className="ap-table" aria-label="List prices">
                <thead>
                  <tr>
                    <th scope="col">Model</th>
                    <th scope="col" className="ap-num">
                      Input
                    </th>
                    <th scope="col" className="ap-num">
                      Output
                    </th>
                    <th scope="col" className="ap-num">
                      Cache read
                    </th>
                    {manage ? <th scope="col" aria-label="Actions" /> : null}
                  </tr>
                </thead>
                <tbody>
                  {result.models.map((m) => (
                    <tr key={`${m.provider}/${m.model}/${m.operation}`}>
                      <td>
                        <code>{m.model}</code>
                        <span className="ap-sub">
                          {m.provider}
                          {m.operation !== "chat" ? ` · ${m.operation}` : ""}
                          {m.context_tiers.length ? ` · higher price ${m.context_tiers.join(", ").replaceAll("_", " ")}` : ""}
                        </span>
                      </td>
                      <td className="ap-num">{cell(m.standard.input)}</td>
                      <td className="ap-num">{cell(m.standard.output)}</td>
                      <td className="ap-num">{cell(m.standard.cache_read)}</td>
                      {manage ? (
                        <td className="ap-num">
                          <button type="button" className="ah-btn ah-btn--ghost ah-btn--sm" onClick={() => use(m)} aria-label={`Start from this: ${m.model}`}>
                            Start from this
                          </button>
                        </td>
                      ) : null}
                    </tr>
                  ))}
                </tbody>
              </table>
              {result.matches > result.models.length ? (
                <p className="ap-help">
                  Showing {result.models.length} of {result.matches} matches. Add words to narrow the search.
                </p>
              ) : null}
            </div>
          )
        ) : null}
      </div>
    </section>
  );
}
