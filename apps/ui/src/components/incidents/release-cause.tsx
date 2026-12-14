import Link from "next/link";
import type { IncidentRelease, NamedApp } from "@/lib/identity";
import { formatExact } from "@/lib/passkey-settings";
import { reasonRows, releaseCauseHeading, releaseCauseLine } from "@/lib/release-cause";
import { releaseHref } from "@/lib/releases";
import "./incidents.css";

/**
 * The release an Incident is blamed on (Figma RL8, "Incident/Release cause block"): when the
 * Incident started after it, what it was compared with, and the signals that made the
 * bad-release check judge it faulty, before and after. Neutral, with red only for a failing value.
 */
export function ReleaseCauseBlock({ project, release, apps, tz }: { project: string; release: IncidentRelease; apps: NamedApp[]; tz: string }) {
  const app = apps.find((a) => a.id === release.app_id)?.name ?? null;
  const rows = reasonRows(release.reasons);
  const before = release.previous?.version ?? "Before";
  return (
    <section className="inc-section inc-release" aria-labelledby="inc-release-h">
      <div className="inc-section__head">
        <h2 id="inc-release-h">{releaseCauseHeading(release)}</h2>
        <Link className="ah-btn ah-btn--secondary ah-btn--sm" href={releaseHref(project, release.id, { env: release.environment })}>
          Open release {release.version}
        </Link>
      </div>
      <p className="inc-note">{releaseCauseLine(release, app, (iso) => formatExact(iso, tz))}</p>
      {rows.length > 0 ? (
        <table className="inc-release__table" aria-label={`${release.version} against ${before}`}>
          <thead>
            <tr>
              <th scope="col">Signal</th>
              <th scope="col" className="tr-num">
                {before}
              </th>
              <th scope="col" className="tr-num">
                {release.version}
              </th>
              <th scope="col" className="tr-num">
                Rule that fired
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.key}>
                <th scope="row">{r.signal}</th>
                <td className="tr-num">{r.before}</td>
                <td className={`tr-num${r.failed ? " inc-release__bad" : ""}`}>{r.after}</td>
                <td className="tr-num inc-release__rule">{r.rule}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <p className="inc-note">The comparison that judged this release is no longer kept.</p>
      )}
    </section>
  );
}
