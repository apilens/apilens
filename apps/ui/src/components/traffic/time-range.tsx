"use client";

import { useRouter } from "next/navigation";
import { asExploreQuery, pickedScope } from "@/lib/explore-query";
import { TRAFFIC_RANGES, type TrafficState, shownRange, trafficHref, trafficRangeOf } from "@/lib/traffic";
import { ExploreTimeRange, type RangePick, TimeRangeFilter } from "../explore/time-range";

/**
 * Applies a pick from Explore's date picker to Traffic. A relative pick (a preset, 10 minutes, a
 * typed duration) stays relative, so the trigger keeps saying "Last 10 minutes"; a window on the
 * calendar stays a window.
 */
function useTrafficRange(project: string, q: TrafficState): (r: RangePick) => void {
  const router = useRouter();
  return (r) => {
    if (!r.from && !r.to) {
      router.push(trafficHref(project, { ...q, last: undefined, ...trafficRangeOf(r.range), from: "", to: "" }));
      return;
    }
    const s = pickedScope(r, TRAFFIC_RANGES);
    router.push(trafficHref(project, "range" in s ? { ...q, range: s.range as TrafficState["range"], last: undefined, from: "", to: "" } : { ...q, ...s }));
  };
}

/** The sidebar's Time range, exactly Explore's (ExploreTimeRange: a label over the picker's trigger). */
export function TrafficTimeRange({ project, query: q }: { project: string; query: TrafficState }) {
  const onRange = useTrafficRange(project, q);
  return <ExploreTimeRange query={asExploreQuery({ ...q, range: shownRange(q) })} onRange={onRange} />;
}

/** The page filters' Time range, Explore's (TimeRangeFilter). */
export function TrafficTimeFilter({ project, query: q }: { project: string; query: TrafficState }) {
  const onRange = useTrafficRange(project, q);
  return <TimeRangeFilter query={asExploreQuery({ ...q, range: shownRange(q) })} onRange={onRange} />;
}
