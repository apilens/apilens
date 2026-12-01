"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { asExploreQuery, pickedScope } from "@/lib/explore-query";
import { TRAFFIC_RANGES, type TrafficState, trafficHref } from "@/lib/traffic";
import { type RangePick, TimeRangeFacet, TimeRangePill } from "../explore/time-range";

/**
 * Applies a pick from Explore's date picker to Traffic. Traffic reads its four presets as ranges;
 * any other pick (a typed duration, 10 minutes, a window on the calendar) becomes a window ending
 * at its end, or now.
 */
function useTrafficRange(project: string, q: TrafficState): (r: RangePick) => void {
  const router = useRouter();
  return (r) => {
    const s = pickedScope(r, TRAFFIC_RANGES);
    router.push(trafficHref(project, "range" in s ? { ...q, range: s.range as TrafficState["range"], from: "", to: "" } : { ...q, ...s }));
  };
}

/** The sidebar's Time Range, Explore's own (TimeRangeFacet: one bordered button that opens the date picker). */
export function TrafficTimeRange({ project, query: q }: { project: string; query: TrafficState }) {
  const onRange = useTrafficRange(project, q);
  const [open, setOpen] = useState(true);
  return <TimeRangeFacet query={asExploreQuery(q)} onRange={onRange} open={open} onToggle={() => setOpen((o) => !o)} />;
}

/**
 * The filter bar's Time range pill, Explore's (TimeRangePill): absent at the default 24 hours,
 * otherwise `Time range = Last 7 days` (or the window), opening the same date picker; × resets.
 */
export function TrafficTimePill({ project, query: q }: { project: string; query: TrafficState }) {
  const onRange = useTrafficRange(project, q);
  return <TimeRangePill query={asExploreQuery(q)} onRange={onRange} />;
}
