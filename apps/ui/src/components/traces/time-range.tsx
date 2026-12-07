"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { CONSUMER_RANGES } from "@/lib/consumers";
import { asExploreQuery, pickedScope } from "@/lib/explore-query";
import type { QueryRange } from "@/lib/identity";
import { type TracesQuery, tracesHref } from "@/lib/traces";
import { TimeRangeFacet } from "../explore/time-range";

/** The sidebar's Time Range, Explore's own, applied as the AI view applies it (pickedScope). */
export function TracesTimeRange({ project, query: q }: { project: string; query: TracesQuery }) {
  const router = useRouter();
  const [open, setOpen] = useState(true);
  return (
    <TimeRangeFacet
      query={asExploreQuery(q)}
      onRange={(r) => {
        const s = pickedScope(r, CONSUMER_RANGES);
        router.push(tracesHref(project, "range" in s ? { ...q, range: s.range as QueryRange, from: "", to: "" } : { ...q, ...s }), { scroll: false });
      }}
      open={open}
      onToggle={() => setOpen((o) => !o)}
    />
  );
}
