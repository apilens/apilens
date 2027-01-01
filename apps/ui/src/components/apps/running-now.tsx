import type { RunningEnvironment } from "@/lib/app-page";

/**
 * An app page's Running now (Figma 5.15 C1–C4): per environment, its state and the versions its live
 * instances run (instances that sent a heartbeat in the last 2 minutes), with the commit, how many
 * instances and since when. Two versions at once is amber, an environment that stopped reporting is
 * red. A version the SDK did not send says so, with how to send it. `envs` is null when the app's
 * status could not be read.
 */
export function RunningNow({ envs }: { envs: RunningEnvironment[] | null }) {
  const unset = (envs ?? []).some((e) => e.versions.some((v) => !v.version));
  return (
    <section className="ap-sec" aria-labelledby="ap-running">
      <div className="ap-sec__head">
        <h2 id="ap-running" className="ap-sec__title">
          Running now
        </h2>
        <span className="ap-sec__hint">Instances that sent a heartbeat in the last 2 minutes</span>
      </div>
      {envs === null ? (
        <p className="ap-sec__note" role="alert">
          Running now could not be loaded.
        </p>
      ) : envs.length === 0 ? (
        <p className="ap-sec__note">No instance has reported yet.</p>
      ) : (
        <table className="tr-table ap-table ap-running" aria-label="Running now">
          <thead>
            <tr>
              <th scope="col">Environment</th>
              <th scope="col">
                <span className="tr-vh">State</span>
              </th>
              <th scope="col">Version</th>
              <th scope="col">Commit</th>
              <th scope="col" className="tbl-num">
                Instances
              </th>
              <th scope="col" className="ap-seen">
                Running since
              </th>
            </tr>
          </thead>
          <tbody>
            {envs.flatMap((e) => {
              const versions = e.versions.length ? e.versions : [null];
              return versions.map((v, i) => (
                <tr key={`${e.environment} ${v?.version ?? "-"}`} className={`ap-row is-${e.tone === "default" ? "default" : e.tone}`}>
                  <td className="ap-name">{i === 0 ? e.environment : ""}</td>
                  <td className="ap-status">{i === 0 ? e.note : ""}</td>
                  <td className={`ap-version${v && !v.version ? " ap-dim" : ""}`}>{v ? v.version || "Not set" : "—"}</td>
                  <td className="ap-version ap-dim">{v?.commit || "—"}</td>
                  <td className="tbl-num">{v ? v.instances : 0}</td>
                  <td className="ap-dim ap-seen">{v?.since ?? "—"}</td>
                </tr>
              ));
            })}
          </tbody>
        </table>
      )}
      {unset ? <p className="ap-sec__tip">Set APILENS_RELEASE (or let the SDK read it from your CI) to see which version runs where.</p> : null}
    </section>
  );
}
