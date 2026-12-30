/**
 * A bar inside a table row, in the chart's colours (traces.css .trx-meter): one track the row's
 * height rhythm allows (6px, corners of a mark), filled to `fill` of its width by `parts`, each
 * part's share by its `value`, 2px apart as the chart's bars are. Its words are its tooltip and
 * its accessible name.
 */
export type MeterTone = "accent" | "neutral" | "muted" | "warn" | "error";

export function Meter({ parts, fill = 1, label }: { parts: readonly { key: string; value: number; tone: MeterTone }[]; /** 0..1 of the track. */ fill?: number; label: string }) {
  return (
    <span className="trx-meter" role="img" aria-label={label} title={label}>
      <span className="trx-meter__fill" style={{ width: `${Math.min(1, Math.max(0, fill)) * 100}%` }}>
        {parts.map((p) => (p.value > 0 ? <span key={p.key} className={`trx-meter__part trx-tone--${p.tone}`} style={{ flexGrow: p.value }} /> : null))}
      </span>
    </span>
  );
}

/** A tone's swatch for a legend, as the chart's legend dot. */
export const MeterKey = ({ tone }: { tone: MeterTone }) => <i className={`trx-key trx-tone--${tone}`} aria-hidden="true" />;
