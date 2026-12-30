// The Traces page's filters as the shared filter bar takes them (components/explore/filter-bar.tsx):
// each chip a pill whose × leads to the page without it, each fixed or read value an option whose
// link sets it. App, Environment and Time range are page filters beside the bar, never pills.
import { type AttrCond, MAX_ATTRS, OP_WORDS, attrInput, attrText, encodeAttr, parseAttr, readTyping, typedCond } from "./span-attrs";
import { type Choice, type TraceFilterField, type TracesQuery, TEXT_FIELDS, TRACE_FIELDS, fixedChoices, filterValue, traceChips, withFilter } from "./traces";

/** A pill of the bar: one trace filter in force. */
export interface TracePill {
  key: TraceFilterField;
  label: string;
  op: string;
  value: string;
  mono: boolean;
  without: string;
}

/** One value to pick for a field. */
export interface TraceOption {
  value: string;
  label: string;
  on: boolean;
  href: string;
}

/** Every filter in force as a pill; `names` turns a consumer id into its name when it is known. */
export function tracePills(q: TracesQuery, href: (next: TracesQuery) => string, names: ReadonlyMap<string, string> = new Map()): (TracePill & { tip?: string; edit?: { field: string; text: string } })[] {
  const chips = traceChips(q).map((c) => ({
    key: c.field,
    label: spanFieldWords(c.field, q.rows).label ?? c.label,
    ...(spanFieldWords(c.field, q.rows).tip ? { tip: `${spanFieldWords(c.field, q.rows).tip}: ${c.value}` } : {}),
    op: c.op || "=",
    value: c.field === "consumer" ? (names.get(c.value) ?? c.value) : c.value,
    mono: c.field === "endpoint",
    without: href(withFilter(q, c.field, "")),
  }));
  return [...chips, ...attrPills(q, href)];
}

/** A field's values as options: its fixed ones, else the ones read from the project (`read`). */
export function traceOptions(field: TraceFilterField, q: TracesQuery, href: (next: TracesQuery) => string, read: readonly Choice[] = []): TraceOption[] {
  const current = filterValue(q, field);
  return (fixedChoices(field) ?? read).map((c) => ({ value: c.value, label: c.label, on: c.value === current, href: href(withFilter(q, field, c.value)) }));
}

/** Whether a field takes a typed value (a service, part of a span's name) rather than one from a list. */
export const isTyped = (field: TraceFilterField) => TEXT_FIELDS.includes(field);

/** The page without the added filters: App, Environment and Time range stay. */
export function withoutFilters(q: TracesQuery): TracesQuery {
  return TRACE_FIELDS.reduce<TracesQuery>((out, { field }) => withFilter(out, field, ""), { ...q, attrs: [] });
}

// Span attributes --------------------------------------------------------------------------------

/** What a span condition does in the view: narrows the spans, or keeps the traces that have such a span. */
const spanWhere = (rows: TracesQuery["rows"], what: string) => (rows === "spans" ? `Spans where ${what}` : `Traces with a span where ${what}`);

/** The page with `enc` added to its attribute conditions (once; at most MAX_ATTRS). */
export function withAttr(q: TracesQuery, enc: string): TracesQuery {
  const now = q.attrs ?? [];
  return now.includes(enc) || now.length >= MAX_ATTRS ? q : { ...q, attrs: [...now, enc] };
}

/** Each attribute condition as a pill. In the Traces view it reads "Span …": it keeps traces by their spans. */
export function attrPills(q: TracesQuery, href: (next: TracesQuery) => string): (TracePill & { edit: { field: string; text: string }; tip: string })[] {
  return (q.attrs ?? []).flatMap((enc) => {
    const c = parseAttr(enc);
    if (!c) return [];
    return [
      {
        key: `attr:${enc}` as TraceFilterField,
        label: q.rows === "spans" ? c.key : `Span ${c.key}`,
        op: OP_WORDS[c.op],
        value: c.value,
        mono: true,
        without: href({ ...q, attrs: (q.attrs ?? []).filter((a) => a !== enc) }),
        edit: { field: ATTR_FIELD, text: attrInput(c) },
        tip: spanWhere(q.rows, attrText(c)),
      },
    ];
  });
}

/** The filter bar's key for the Span attribute field. */
export const ATTR_FIELD = "attr";

/** One row of the Span attribute field: fills the input for the next step, or applies a condition. */
export interface AttrRow {
  key: string;
  text: string;
  detail?: string;
  count?: number;
  mono?: boolean;
  fill?: string;
  href?: string;
}

/**
 * The Span attribute field's rows for what is typed: keys to pick (with their span counts), then
 * the operators, then the key's values or the typed value itself. `keys` and `values` are the
 * suggestions read for the text (null while they load).
 */
export function attrRows(text: string, q: TracesQuery, href: (next: TracesQuery) => string, keys: readonly { value: string; spans: number }[] | null, values: readonly { value: string; spans: number }[] | null): AttrRow[] {
  const r = readTyping(text);
  const apply = (c: AttrCond) => href(withAttr(q, encodeAttr(c)));
  if (r.stage === "key") {
    const needle = r.key.toLowerCase();
    const list = (keys ?? []).filter((k) => !needle || k.value.toLowerCase().includes(needle));
    const rows: AttrRow[] = list.map((k) => ({ key: `k:${k.value}`, text: k.value, count: k.spans, mono: true, fill: `${k.value} ` }));
    if (r.key && !list.some((k) => k.value === r.key) && /^[A-Za-z0-9_.\-/@]{1,128}$/.test(r.key)) rows.unshift({ key: "k:typed", text: r.key, detail: "key", mono: true, fill: `${r.key} ` });
    return rows;
  }
  if (r.stage === "op") {
    return [
      { key: "op:eq", text: `${r.key} = …`, mono: true, fill: `${r.key} = ` },
      { key: "op:neq", text: `${r.key} ≠ …`, mono: true, fill: `${r.key} != ` },
      { key: "op:contains", text: `${r.key} contains …`, mono: true, fill: `${r.key} contains ` },
      { key: "op:exists", text: `${r.key} exists`, mono: true, detail: "add", href: apply({ key: r.key, op: "exists", value: "" }) },
    ];
  }
  if (r.op === "exists") return [{ key: "exists", text: `${r.key} exists`, mono: true, detail: "add", href: apply({ key: r.key, op: "exists", value: "" }) }];
  const rows: AttrRow[] = [];
  const typed = typedCond(text);
  if (typed) rows.push({ key: "typed", text: attrText(typed), detail: "add", mono: true, href: apply(typed) });
  const needle = r.value.toLowerCase();
  for (const v of values ?? []) {
    if (needle && !v.value.toLowerCase().includes(needle)) continue;
    if (typed && v.value === typed.value) continue;
    rows.push({ key: `v:${v.value}`, text: v.value, count: v.spans, mono: true, href: apply({ key: r.key, op: r.op, value: v.value }) });
  }
  return rows;
}

/** In the Traces view a span field reads "Span …" and says it keeps traces by their spans. */
export function spanFieldWords(field: TraceFilterField, rows: TracesQuery["rows"]): { label?: string; tip?: string } {
  if (rows === "spans" || (field !== "service" && field !== "spanName")) return {};
  return { label: field === "service" ? "Span service" : "Span name", tip: field === "service" ? "Traces with a span this service recorded" : "Traces with a span whose name holds this text" };
}
