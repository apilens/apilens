import { type Estimated, estimateTitle, reliabilityLabel } from "@/lib/estimates";
import "./traces.css";

/**
 * The reliability marker beside a number estimated from stored spans (ADR 0018): nothing for an
 * exact one, a quiet "est." for a reliable estimate, a "low confidence" badge for a weak one. Its
 * tooltip says how many stored spans are behind the number and the margin of the count.
 */
export function EstimateMark({ estimate }: { estimate: Estimated }) {
  const label = reliabilityLabel(estimate.reliability);
  if (!label) return null;
  const title = estimateTitle(estimate);
  if (estimate.reliability === "low") {
    return (
      <span className="tc-kind tc-kind--estimated" title={title}>
        {label}
      </span>
    );
  }
  return (
    <span className="tr-muted" title={title}>
      {" "}
      {label}
    </span>
  );
}
