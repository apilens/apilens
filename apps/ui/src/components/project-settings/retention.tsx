import type { Retention } from "@/lib/identity";
import { LINKS, extLink } from "@/lib/links";
import { afterRetention, formatPeriod, retentionDocsUrl } from "@/lib/retention";
import "../org-settings/org-settings.css";
import "../security/security.css";
import "./capture.css";
import "./retention.css";

/** What the page loaded: the signals, or the sentence for a read that failed. */
export type RetentionLoad = Retention | { error: string };

/**
 * The Retention card at the bottom of `/project/<project>/settings/usage` (#818, #753 D10; formerly its
 * own page): how long each signal is kept and what happens after, from
 * `GET /projects/{slug}/retention`. Read-only for everyone: retention is set per install by its
 * operator, never per project. It streams in behind RetentionLoading.
 */
export function RetentionTable({ data }: { data: RetentionLoad }) {
  if ("error" in data) {
    return (
      <p className="pk-load-err" role="alert">
        {data.error}
      </p>
    );
  }
  const signals = data.signals ?? [];
  return (
    <section id="retention" className="os-card rt" aria-labelledby="rt-periods">
      <div className="os-card__head">
        <h2 id="rt-periods">Retention</h2>
        <p>
          Data older than its period is deleted automatically and can’t be recovered. Retention is the same for every project on this install; only its
          operator can change it, in the server config (<code>retention.&lt;signal&gt;</code>).{" "}
          <a className="cp-link" {...extLink(retentionDocsUrl(LINKS.docs))}>
            How to change retention
          </a>
        </p>
      </div>
      <div className="os-card__body">
        {signals.length === 0 ? (
          <p className="cps-empty">This install reports no retention periods.</p>
        ) : (
          <table className="pk-table rt-table" aria-labelledby="rt-periods">
            <thead>
              <tr>
                <th scope="col">Data</th>
                <th scope="col">Kept for</th>
                <th scope="col">After that</th>
              </tr>
            </thead>
            <tbody>
              {signals.map((s) => (
                <tr key={s.key} className="pk-row">
                  <th scope="row">
                    <span className="rt-label">{s.label}</span>
                    {s.covers ? <span className="rt-covers">{s.covers}</span> : null}
                  </th>
                  <td data-label="Kept for" className="rt-period">
                    {formatPeriod(s.period_days)}
                    {s.configurable ? null : <span className="ah-badge rt-fixed">Fixed</span>}
                  </td>
                  <td data-label="After that">{afterRetention(s, signals)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </section>
  );
}

/** Placeholder rows while the periods load. */
export function RetentionLoading() {
  return (
    <section id="retention" className="os-card rt-loading" aria-busy="true" aria-labelledby="rt-loading">
      <div className="os-card__head">
        <h2 id="rt-loading">Retention</h2>
        <p className="pk-sr" aria-live="polite">
          Loading the retention periods…
        </p>
      </div>
      <div className="os-card__body" aria-hidden="true">
        {[0, 1, 2, 3, 4, 5].map((i) => (
          <div key={i} className="rt-bone-row">
            <span className="rt-bone rt-bone--name" />
            <span className="rt-bone rt-bone--cell" />
            <span className="rt-bone rt-bone--wide" />
          </div>
        ))}
      </div>
    </section>
  );
}
