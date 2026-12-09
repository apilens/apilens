"use client";

import { useTimeZone } from "@/lib/time-zone-context";
import { zoned } from "@/lib/time-zone";

/**
 * When a log was written, in the viewer's time zone, to the millisecond: `Dec 9, 14:02:11.482`.
 * `minutes` drops the seconds, for an axis: `Dec 9, 14:02`.
 */
export function LogTime({ at, minutes = false }: { at: string; minutes?: boolean }) {
  const tz = useTimeZone();
  const options: Intl.DateTimeFormatOptions = minutes
    ? { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }
    : { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit", fractionalSecondDigits: 3, hourCycle: "h23" };
  const text = zoned("en-US", options, tz).format(new Date(at));
  return <time dateTime={at}>{text}</time>;
}
