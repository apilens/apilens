// The browser app's pages (ADR 0019, ADR 0020): the time ranges and URL state they share.
import type { QueryRange } from "./identity";

export const RUM_RANGES: readonly QueryRange[] = ["1h", "6h", "24h", "7d"];
export const RUM_RANGE_LABEL: Record<QueryRange, string> = { "1h": "hour", "6h": "6 hours", "24h": "24 hours", "7d": "7 days" };
export const DEFAULT_RUM_RANGE: QueryRange = "24h";

export interface RumQuery {
  range: QueryRange;
  env: string;
}
