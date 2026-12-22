import type { DependencyKind, RequestDeps } from "@/lib/identity";
import { ESTIMATED_DEPS_LABEL, KIND_LABEL, depName, depsNotes } from "@/lib/traces";
import { formatLatency } from "@/lib/traffic";
import "../traffic/traffic.css";
import "./traces.css";

const formatCount = (n: number) => n.toLocaleString("en-US");

/**
 * What one request called: its dependency summary. The SDK's is exact; one built from stored
 * spans is labelled an estimate, always, because it is a lower bound and is in no aggregate.
 * Renders nothing when the request has no summary of either kind.
 */
export function DepsSummary({ deps, title = "Dependencies" }: { deps: RequestDeps | null | undefined; title?: string }) {
  if (!deps?.groups?.length) return null;
  const notes = depsNotes(deps);
  return (
    <section className="tc-deps" aria-label={title}>
      <h2 className="tc-deps__title">
        {title}
        {deps.estimated ? <span className="tc-kind tc-kind--estimated">{ESTIMATED_DEPS_LABEL}</span> : null}
      </h2>
      <div className="tr-tablewrap">
        <table className="tr-table">
          <thead>
            <tr>
              <th scope="col">Dependency</th>
              <th scope="col">Kind</th>
              <th scope="col" className="tbl-num">
                Calls
              </th>
              <th scope="col" className="tbl-num">
                Failed
              </th>
              <th scope="col" className="tbl-num">
                Total time
              </th>
              <th scope="col" className="tbl-num">
                Slowest
              </th>
            </tr>
          </thead>
          <tbody>
            {deps.groups.map((g) => {
              const kind = (g.kind in KIND_LABEL ? g.kind : "other") as DependencyKind;
              return (
                <tr key={`${g.kind}|${g.system}|${g.target}|${g.operation}`} className="tr-row">
                  <td>
                    <code>{depName({ ...g, kind })}</code>
                  </td>
                  <td>{KIND_LABEL[kind]}</td>
                  <td className="tbl-num">{formatCount(g.calls)}</td>
                  <td className={`tbl-num${g.errors ? " tc-failed" : " tr-muted"}`}>{g.errors ? formatCount(g.errors) : "–"}</td>
                  <td className="tbl-num">{formatLatency(g.total_ms)}</td>
                  <td className="tbl-num">{formatLatency(g.max_ms)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {notes.map((n) => (
        <p key={n} className="exd-tl__note">
          {n}
        </p>
      ))}
    </section>
  );
}
