"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { type AiQuery, aiHref } from "@/lib/ai-view";
import { CONSUMER_RANGES } from "@/lib/consumers";
import { type ExploreQuery, type ExploreRange, rangeMs } from "@/lib/explore-query";
import type { QueryRange } from "@/lib/identity";
import { type RangePick, TimeRangeFacet } from "../explore/time-range";

const asExplore = (q: AiQuery): ExploreQuery => ({ range: q.range as ExploreRange, from: q.from || undefined, to: q.to || undefined, conds: [] });

/**
 * The sidebar's Time Range, Explore's own, applied as Consumers applies it: the four presets are
 * ranges; any other pick becomes a window ending at its end, or now.
 */
export function AiTimeRange({ project, query: q }: { project: string; query: AiQuery }) {
  const router = useRouter();
  const [open, setOpen] = useState(true);
  const onRange = (r: RangePick) => {
    if (!r.from && (CONSUMER_RANGES as readonly string[]).includes(r.range)) {
      return router.push(aiHref(project, { ...q, range: r.range as QueryRange, from: "", to: "" }), { scroll: false });
    }
    const end = r.to ? Date.parse(r.to) : Date.now();
    const start = r.from ? Date.parse(r.from) : end - rangeMs(r.range);
    const iso = (t: number) => new Date(Math.floor(t / 1000) * 1000).toISOString().replace(".000Z", "Z");
    router.push(aiHref(project, { ...q, from: iso(start), to: iso(end) }), { scroll: false });
  };
  return <TimeRangeFacet query={asExplore(q)} onRange={onRange} open={open} onToggle={() => setOpen((o) => !o)} />;
}
