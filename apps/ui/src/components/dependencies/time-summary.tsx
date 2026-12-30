import { type DependenciesQuery, counted, ownCodeMs, ownCodeShare, shareText, shownKinds, timeSpent } from "@/lib/dependencies";
import type { DependenciesSummary } from "@/lib/dependencies-read";

/**
 * Where the request time went (Figma 645:1451): all of it, the app's own code, then each kind of
 * dependency, whatever the kind filter is. `data` null draws loading blocks. A kind without counts
 * says so: an SDK that does not count its calls sends the same as an app that makes none.
 */
export function TimeSummary({ data, picked }: { data: DependenciesSummary | null; picked: DependenciesQuery["dep"] }) {
  const parts = [
    { label: "Request time", value: data && timeSpent(data.request_ms), note: data && counted(data.requests, "request") },
    { label: "Own code", value: data && timeSpent(ownCodeMs(data)), note: data && shareText(ownCodeShare(data), 0) },
    ...shownKinds(data?.kinds ?? [], picked).map(({ kind, label }) => {
      const total = data?.kinds.find((k) => k.kind === kind);
      return { label, value: total ? timeSpent(total.total_ms) : "–", note: total ? counted(total.calls, "call") : "None counted" };
    }),
  ];
  return (
    <dl className={`dpx-time${data ? "" : " is-loading"}`} aria-label="Request time" aria-busy={data === null || undefined}>
      {parts.map((p) => (
        <div key={p.label}>
          <dt>{p.label}</dt>
          {data ? (
            <>
              <dd className="dpx-time__value">{p.value}</dd>
              <dd>{p.note}</dd>
            </>
          ) : (
            <dd aria-hidden="true">
              <span className="trx-bone dpx-time__bone" />
              <span className="trx-bone dpx-time__bone" />
            </dd>
          )}
        </div>
      ))}
    </dl>
  );
}
