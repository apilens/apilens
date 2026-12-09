import Link from "next/link";
import { formatCount } from "@/lib/first-data";
import type { LogFacets } from "@/lib/identity";
import { LEVEL_LABEL, type LogsQuery, facetCondition, levelKey, logsHref, withFilter, withoutFilter } from "@/lib/logs";

/** One field of the sidebar: its name and the values counted. */
export interface SidebarField {
  field: string;
  label: string;
  facets: LogFacets | null;
}

/**
 * The fields beside the logs: for each, the values the filtered logs carry and how many, most
 * first. A value is a checkbox-like link: ticking it shows only logs with that value, ticking a
 * second value of the same field shows logs with either. Each field counts under every condition
 * but its own, so ticking one value never hides the others.
 */
export function LogFieldsPanel({ project, query: q, fields }: { project: string; query: LogsQuery; fields: SidebarField[] }) {
  const shown = fields.map((f) => ({ ...f, values: withTicked(f, q.filters) })).filter((f) => f.values.length > 0);
  if (shown.length === 0) return null;
  return (
    <nav className="lg-fields" aria-label="Fields">
      {shown.map((f) => (
        <section key={f.field} className="lg-field">
          <h2 className="lg-field__name">{f.label}</h2>
          <ul>
            {f.values.map((v) => {
              const cond = facetCondition(f.field, v.value);
              const on = q.filters.includes(cond);
              const text = f.field === "level" ? (LEVEL_LABEL[v.value as keyof typeof LEVEL_LABEL] ?? v.value.toLowerCase()) : v.label || v.value || "(empty)";
              return (
                <li key={v.value}>
                  <Link
                    className={`lg-fv${on ? " lg-fv--on" : ""}`}
                    href={logsHref(project, q, { filters: on ? withoutFilter(q.filters, cond) : withFilter(q.filters, cond) })}
                    scroll={false}
                    role="checkbox"
                    aria-checked={on}
                    title={on ? `Stop filtering by ${text}` : `Show logs where ${f.label.toLowerCase()} is ${text}`}
                  >
                    <span className="lg-fv__box" aria-hidden="true" />
                    <span className={`lg-fv__text${f.field === "level" ? ` lg-level lg-level--${levelKey(v.value)}` : ""}`}>{text}</span>
                    <span className="lg-fv__n">{v.count === null ? "" : formatCount(v.count)}</span>
                  </Link>
                </li>
              );
            })}
          </ul>
        </section>
      ))}
    </nav>
  );
}

/**
 * A field's counted values, then the ticked values the count did not reach (beyond the top few),
 * so a filter in use is always shown and can be unticked here.
 */
function withTicked(f: SidebarField, filters: readonly string[]): { value: string; label: string; count: number | null }[] {
  const counted = (f.facets?.values ?? []).map((v) => ({ ...v, count: v.count as number | null }));
  const seen = new Set(counted.map((v) => facetCondition(f.field, v.value)));
  const prefix = `${f.field}:eq:`;
  const ticked = filters.filter((c) => c.startsWith(prefix) && !seen.has(c)).map((c) => ({ value: c.slice(prefix.length), label: "", count: null }));
  return [...counted, ...ticked];
}
