import type { Retention } from "@/lib/identity";
import { LINKS, extLink } from "@/lib/links";
import { formatPeriod, retentionDocsUrl } from "@/lib/retention";
import { SettingsCard, SettingsEmpty } from "../settings/settings";
import "../security/security.css";
import "./retention.css";

/** What the page loaded: the signals, or the sentence for a read that failed. */
export type RetentionLoad = Retention | { error: string };

const DESCRIPTION = "Set by the install’s operator, the same for every project.";

/**
 * The Retention card at the bottom of `/project/<project>/settings/stats` (#818, #753 D10; formerly its
 * own page): how long each signal is kept, one small tile each, from `GET /projects/{slug}/retention`.
 * Read-only for everyone: retention is set per install by its operator, never per project. It
 * streams in behind RetentionLoading.
 */
export function RetentionTable({ data }: { data: RetentionLoad }) {
  const signals = "error" in data ? [] : (data.signals ?? []);
  return (
    <SettingsCard
      id="retention"
      title="Retention"
      description={
        <>
          {DESCRIPTION} Older data is deleted and can’t be recovered.{" "}
          <a className="cp-link" {...extLink(retentionDocsUrl(LINKS.docs))}>
            How to change retention
          </a>
        </>
      }
    >
      {"error" in data ? (
        <div className="st-card__body">
          <p className="pk-load-err" role="alert">
            {data.error}
          </p>
        </div>
      ) : signals.length === 0 ? (
        <SettingsEmpty title="No retention periods">This install reports no retention periods.</SettingsEmpty>
      ) : (
        <div className="st-card__body">
          <dl className="rt-tiles" aria-label="Kept for">
            {signals.map((s) => (
              <div key={s.key} className="rt-tile" title={s.covers || undefined}>
                <dt>{s.label}</dt>
                <dd>
                  {formatPeriod(s.period_days)}
                  {s.configurable ? null : <span className="rt-fixed">Fixed</span>}
                </dd>
              </div>
            ))}
          </dl>
        </div>
      )}
    </SettingsCard>
  );
}

/** Placeholder tiles while the periods load. */
export function RetentionLoading() {
  return (
    <section id="retention" className="st-card" aria-busy="true" aria-labelledby="retention-title">
      <div className="st-card__head">
        <div className="st-card__text">
          <h2 id="retention-title">Retention</h2>
          <p>{DESCRIPTION}</p>
          <p className="pk-sr" aria-live="polite">
            Loading the retention periods…
          </p>
        </div>
      </div>
      <div className="st-card__body" aria-hidden="true">
        <div className="rt-tiles">
          {[0, 1, 2].map((i) => (
            <div key={i} className="rt-tile">
              <span className="rt-bone rt-bone--l" />
              <span className="rt-bone rt-bone--v" />
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}
