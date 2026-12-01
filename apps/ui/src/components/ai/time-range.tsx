"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { type AiQuery, aiHref } from "@/lib/ai-view";
import { CONSUMER_RANGES } from "@/lib/consumers";
import { asExploreQuery, pickedScope } from "@/lib/explore-query";
import type { QueryRange } from "@/lib/identity";
import { TimeRangeFacet } from "../explore/time-range";

/** The sidebar's Time Range, Explore's own, applied as Consumers applies it (pickedScope). */
export function AiTimeRange({ project, query: q }: { project: string; query: AiQuery }) {
  const router = useRouter();
  const [open, setOpen] = useState(true);
  return (
    <TimeRangeFacet
      query={asExploreQuery(q)}
      onRange={(r) => {
        const s = pickedScope(r, CONSUMER_RANGES);
        router.push(aiHref(project, "range" in s ? { ...q, range: s.range as QueryRange, from: "", to: "" } : { ...q, ...s }), { scroll: false });
      }}
      open={open}
      onToggle={() => setOpen((o) => !o)}
    />
  );
}
