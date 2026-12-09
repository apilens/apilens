"use client";

import { useTimeZone } from "@/lib/time-zone-context";
import { zoned } from "@/lib/time-zone";

/** When a log was written, in the viewer's time zone, to the millisecond: `Dec 9, 14:02:11.482`. */
export function LogTime({ at }: { at: string }) {
  const tz = useTimeZone();
  const text = zoned("en-US", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit", fractionalSecondDigits: 3, hourCycle: "h23" }, tz).format(new Date(at));
  return <time dateTime={at}>{text}</time>;
}
