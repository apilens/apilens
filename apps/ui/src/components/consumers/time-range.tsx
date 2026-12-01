"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { CONSUMER_RANGES, type ConsumersQuery, consumersHref } from "@/lib/consumers";
import { asExploreQuery, pickedScope } from "@/lib/explore-query";
import type { QueryRange } from "@/lib/identity";
import { type RangePick, TimeRangeFacet, TimeRangePill } from "../explore/time-range";

/**
 * Applies a pick from Explore's date picker, as Traffic does: the four presets are ranges (the
 * window cleared); any other pick (a typed duration, 10 minutes, days on the calendar) becomes a
 * window ending at its end, or now. Picking a window keeps the filters and closes the drawer.
 */
function useConsumersRange(project: string, q: ConsumersQuery): (r: RangePick) => void {
  const router = useRouter();
  return (r) => {
    const s = pickedScope(r, CONSUMER_RANGES);
    router.push(consumersHref(project, "range" in s ? { ...q, range: s.range as QueryRange, from: "", to: "", consumer: null } : { ...q, ...s, consumer: null }), { scroll: false });
  };
}

/** The sidebar's Time Range, Explore's own (one bordered button that opens the date picker). */
export function ConsumersTimeRange({ project, query: q }: { project: string; query: ConsumersQuery }) {
  const onRange = useConsumersRange(project, q);
  const [open, setOpen] = useState(true);
  return <TimeRangeFacet query={asExploreQuery(q)} onRange={onRange} open={open} onToggle={() => setOpen((o) => !o)} />;
}

/**
 * The filter bar's Time range pill, Explore's and Traffic's (TimeRangePill): absent at the default
 * 24 hours, otherwise `Time range = Last 7 days` (or the window), opening the same date picker;
 * × goes back to the last 24 hours.
 */
export function ConsumersTimePill({ project, query: q }: { project: string; query: ConsumersQuery }) {
  const onRange = useConsumersRange(project, q);
  return <TimeRangePill query={asExploreQuery(q)} onRange={onRange} />;
}
