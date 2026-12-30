// The Traces page's filters as the shared filter bar takes them (components/explore/filter-bar.tsx):
// each chip a pill whose × leads to the page without it, each fixed or read value an option whose
// link sets it. App, Environment and Time range are page filters beside the bar, never pills.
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
export function tracePills(q: TracesQuery, href: (next: TracesQuery) => string, names: ReadonlyMap<string, string> = new Map()): TracePill[] {
  return traceChips(q).map((c) => ({
    key: c.field,
    label: c.label,
    op: c.op || "=",
    value: c.field === "consumer" ? (names.get(c.value) ?? c.value) : c.value,
    mono: c.field === "endpoint",
    without: href(withFilter(q, c.field, "")),
  }));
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
  return TRACE_FIELDS.reduce((out, { field }) => withFilter(out, field, ""), q);
}
