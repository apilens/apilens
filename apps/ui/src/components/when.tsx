"use client";

import { useTimeZone } from "@/lib/time-zone-context";
import { zoned } from "@/lib/time-zone";

/** When something happened, in the viewer's time zone: `Dec 1, 14:02:11`. */
export function CallTime({ at }: { at: string }) {
  const tz = useTimeZone();
  const text = zoned("en-US", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }, tz).format(new Date(at));
  return <time dateTime={at}>{text}</time>;
}
