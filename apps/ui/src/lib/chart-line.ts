/**
 * A line over a chart's bars, through the middle of each bar: `values` against `top`, in a plot
 * `height` px high. It breaks at a null (nothing measured); a value alone between two is a dot
 * under a round line cap.
 */
export function linePath(values: readonly (number | null)[], top: number, slot: number, barW: number, height: number): string {
  let pen = false;
  return values
    .map((v, i) => {
      if (v === null) {
        pen = false;
        return "";
      }
      const at = `${(i * slot + barW / 2).toFixed(1)} ${(height - (v / top) * height).toFixed(1)}`;
      const move = pen ? `L${at}` : `M${at}h0`;
      pen = true;
      return move;
    })
    .join("");
}
