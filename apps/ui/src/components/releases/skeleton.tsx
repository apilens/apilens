import "../states.css";
import "./releases.css";

const LIST_COLUMNS = [
  { label: "Release", w: 120 },
  { label: "Stage", w: 80, width: 112 },
  { label: "Health", w: 70, width: 96 },
  { label: "Adoption", w: 100, width: 116 },
  { label: "Error-free", w: 50, width: 84, num: true },
  { label: "p95", w: 50, width: 72, num: true },
  { label: "New issues", w: 30, width: 84, num: true },
  { label: "First seen", w: 100, width: 128 },
  { label: "Deploys", w: 20, width: 64, num: true },
];

function Bar() {
  return <div className="rel-bar" aria-hidden="true" />;
}

function Stats({ n }: { n: number }) {
  return (
    <div className="rel-stats" style={{ ["--rel-cols" as string]: n }} aria-hidden="true">
      {Array.from({ length: n }, (_, i) => (
        <div key={i} className="rel-stat">
          <span className="rel-sk rel-sk--label" />
          <span className="rel-sk rel-sk--value" />
          <span className="rel-sk rel-sk--sub" />
        </div>
      ))}
    </div>
  );
}

/** Figma RL10 "Loading": three tiles and the releases table with placeholder rows. */
export function ReleasesSkeleton() {
  return (
    <div className="page rel" aria-busy="true">
      <Bar />
      <div className="rel-body">
        <p className="st-sr">Loading releases…</p>
        <Stats n={3} />
        <div className="rel-table-wrap" aria-hidden="true">
          <table className="rel-table">
            <thead>
              <tr>
                {LIST_COLUMNS.map((c) => (
                  <th key={c.label} className={c.num ? "rel-num" : undefined} style={c.width ? { width: c.width } : undefined}>
                    {c.label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {Array.from({ length: 5 }, (_, r) => (
                <tr key={r}>
                  {LIST_COLUMNS.map((c) => (
                    <td key={c.label} className={c.num ? "rel-num" : undefined}>
                      <span className="rel-sk" style={{ width: c.w - (r % 3) * 6, marginLeft: c.num ? "auto" : undefined }} />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}

/** A release while it loads: its five tiles, then a chart's worth of placeholder. */
export function ReleaseSkeleton() {
  return (
    <div className="page rel" aria-busy="true">
      <Bar />
      <div className="rel-body">
        <p className="st-sr">Loading the release…</p>
        <div aria-hidden="true" style={{ display: "grid", gap: 8 }}>
          <span className="rel-sk" style={{ width: 120, height: 18 }} />
          <span className="rel-sk" style={{ width: 420 }} />
        </div>
        <Stats n={5} />
        <span className="rel-sk rel-sk--chart" aria-hidden="true" />
        <span className="rel-sk rel-sk--chart" aria-hidden="true" />
      </div>
    </div>
  );
}
