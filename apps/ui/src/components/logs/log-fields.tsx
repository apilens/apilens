import Link from "next/link";
import { formatCount } from "@/lib/first-data";
import type { LogFacets } from "@/lib/identity";
import { LEVEL_LABEL, type LogsQuery, facetCondition, highCardinality, isSearchable, levelKey, logsHref, logsUrlParams, toggleFacet, withFilter, withoutFilter } from "@/lib/logs";
import { projectHref } from "@/lib/routes";

/** One field of the sidebar: its name and the values counted. */
export interface SidebarField {
  field: string;
  label: string;
  facets: LogFacets | null;
}

type Value = { value: string; label: string; count: number | null };

/**
 * The fields beside the logs: for each, the values the filtered logs carry and how many, most
 * first. A value is a checkbox-like link: ticking it shows only logs with that value, ticking a
 * second value of the same field shows logs with either. Each field counts under every condition
 * but its own, so ticking one value never hides the others.
 *
 * Long lists stay short: a field shows its six most common values, "Show more" opens it to fifty
 * with a search inside its values, and a field whose values are all different (an id) offers the
 * search alone. Fields fold away, and "Fields" picks which attribute keys are shown.
 */
export function LogFieldsPanel({
  project,
  query: q,
  fields,
  attrKeys,
  shownAttrs,
}: {
  project: string;
  query: LogsQuery;
  fields: SidebarField[];
  attrKeys: readonly { field: string; type: string; seen: number }[];
  shownAttrs: readonly string[];
}) {
  const shown = fields.map((f) => ({ ...f, values: withTicked(f, q.filters) })).filter((f) => f.values.length > 0 || q.more === f.field);
  if (shown.length === 0 && attrKeys.length === 0) return null;
  return (
    <nav className="lg-fields" aria-label="Fields">
      {shown.map((f) => (
        <FieldSection key={f.field} project={project} query={q} field={f} />
      ))}
      {attrKeys.length ? <FieldPicker project={project} query={q} keys={attrKeys} shown={shownAttrs} /> : null}
    </nav>
  );
}

function FieldSection({ project, query: q, field: f }: { project: string; query: LogsQuery; field: SidebarField & { values: Value[] } }) {
  const open = q.more === f.field;
  const hasMore = f.facets?.has_more ?? false;
  const counted = f.facets?.values ?? [];
  // An id-like field: its values are listed only when opened (and searched), or when ticked.
  const unique = !open && highCardinality(counted, hasMore);
  const values = unique ? f.values.filter((v) => q.filters.includes(facetCondition(f.field, v.value))) : f.values;
  return (
    <details className="lg-field" open>
      <summary className="lg-field__name">{f.label}</summary>
      {unique ? <p className="lg-field__note">Almost every log has its own value.</p> : null}
      {open && isSearchable(f.field) ? <ValueSearch project={project} query={q} field={f.field} label={f.label} /> : null}
      {values.length ? (
        <ul>
          {values.map((v) => (
            <FieldValue key={v.value} project={project} query={q} field={f} value={v} />
          ))}
        </ul>
      ) : open ? (
        <p className="lg-field__note">No value contains “{q.fsearch}”.</p>
      ) : null}
      <div className="lg-field__more">
        {open ? (
          <>
            {hasMore ? <span>{isSearchable(f.field) ? "More values: search to find them." : "More values than shown."}</span> : null}
            <Link href={logsHref(project, q, { more: "", fsearch: "" })} scroll={false}>
              Show fewer
            </Link>
          </>
        ) : unique && isSearchable(f.field) ? (
          <Link href={logsHref(project, q, { more: f.field, fsearch: "" })} scroll={false}>
            Search values
          </Link>
        ) : hasMore ? (
          <Link href={logsHref(project, q, { more: f.field, fsearch: "" })} scroll={false}>
            Show more
          </Link>
        ) : null}
      </div>
    </details>
  );
}

function FieldValue({ project, query: q, field: f, value: v }: { project: string; query: LogsQuery; field: SidebarField; value: Value }) {
  const cond = facetCondition(f.field, v.value);
  const on = q.filters.includes(cond);
  const text = f.field === "level" ? (LEVEL_LABEL[v.value as keyof typeof LEVEL_LABEL] ?? v.value.toLowerCase()) : v.label || v.value || "(empty)";
  return (
    <li>
      <Link
        className={`lg-fv${on ? " lg-fv--on" : ""}`}
        href={logsHref(project, q, { filters: on ? withoutFilter(q.filters, cond) : withFilter(q.filters, cond) })}
        scroll={false}
        role="checkbox"
        aria-checked={on}
        title={on ? `Stop filtering by ${text}` : `Show logs where ${f.label.toLowerCase()} is ${text}`}
      >
        <span className="ah-checkbox lg-fv__box" aria-hidden="true" />
        <span className={`lg-fv__text${f.field === "level" ? ` lg-level lg-level--${levelKey(v.value)}` : ""}`}>{text}</span>
        <span className="lg-fv__n">{v.count === null ? "" : formatCount(v.count)}</span>
      </Link>
    </li>
  );
}

/** A search inside one field's values: a plain GET form, so it is the URL's `fsearch`. */
function ValueSearch({ project, query: q, field, label }: { project: string; query: LogsQuery; field: string; label: string }) {
  const kept = logsUrlParams({ ...q, more: field, fsearch: "" });
  return (
    <form className="lg-field__search" action={projectHref(project, "logs")} method="get" role="search" aria-label={`Search ${label} values`}>
      {kept.map(([k, v]) => (
        <input key={`${k}=${v}`} type="hidden" name={k} value={v} />
      ))}
      <span className="ob-in lg-field__in">
        <input type="search" name="fsearch" defaultValue={q.fsearch} maxLength={256} autoComplete="off" spellCheck={false} placeholder={`Search ${label}`} />
      </span>
    </form>
  );
}

/** Which attribute keys the sidebar shows: every key seen lately, the shown ones ticked. */
function FieldPicker({ project, query: q, keys, shown }: { project: string; query: LogsQuery; keys: readonly { field: string; type: string; seen: number }[]; shown: readonly string[] }) {
  return (
    <details className="lg-field lg-picker">
      <summary className="lg-field__name">Fields ({keys.length} attributes)</summary>
      <ul>
        {keys.map((k) => {
          const on = shown.includes(k.field);
          return (
            <li key={k.field}>
              <Link className={`lg-fv${on ? " lg-fv--on" : ""}`} href={logsHref(project, q, { facets: toggleFacet(q, shown, k.field), more: "", fsearch: "" })} scroll={false} role="checkbox" aria-checked={on}>
                <span className="ah-checkbox lg-fv__box" aria-hidden="true" />
                <span className="lg-fv__text">{k.field.slice("attr.".length)}</span>
                <span className="lg-fv__n">{k.type === "number" ? "#" : ""}</span>
              </Link>
            </li>
          );
        })}
      </ul>
    </details>
  );
}

/**
 * A field's counted values, then the ticked values the count did not reach (beyond the top few),
 * so a filter in use is always shown and can be unticked here.
 */
function withTicked(f: SidebarField, filters: readonly string[]): Value[] {
  const counted: Value[] = (f.facets?.values ?? []).map((v) => ({ ...v, count: v.count }));
  const seen = new Set(counted.map((v) => facetCondition(f.field, v.value)));
  const prefix = `${f.field}:eq:`;
  const ticked = filters.filter((c) => c.startsWith(prefix) && !seen.has(c)).map((c) => ({ value: c.slice(prefix.length), label: "", count: null }));
  return [...counted, ...ticked];
}
