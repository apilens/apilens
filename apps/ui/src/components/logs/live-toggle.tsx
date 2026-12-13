"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { LIVE_MAX_MS, LIVE_MAX_RATE, LIVE_POLL_MS } from "@/lib/logs";

/**
 * Live: while on, the page reads the newest logs again every few seconds, while the tab is shown.
 * It stops itself, saying why, after ten minutes or when logs arrive faster than they can be read;
 * it cannot start on an older page or a fixed window (`blocked` says why).
 */
export function LiveToggle({ on, onHref, offHref, blocked, rate }: { on: boolean; onHref: string; offHref: string; blocked: string; rate: number }) {
  const router = useRouter();
  const [stopped, setStopped] = useState("");
  useEffect(() => {
    if (!on || blocked) return;
    if (rate > LIVE_MAX_RATE) {
      setStopped(`Live stopped: more than ${LIVE_MAX_RATE} logs a second arrive. Narrow the search to follow them.`);
      router.replace(offHref, { scroll: false });
      return;
    }
    const started = Date.now();
    const id = window.setInterval(() => {
      if (Date.now() - started > LIVE_MAX_MS) {
        setStopped("Live stopped after 10 minutes. Turn it on again to keep following.");
        router.replace(offHref, { scroll: false });
        return;
      }
      if (document.visibilityState === "visible") router.refresh();
    }, LIVE_POLL_MS);
    return () => window.clearInterval(id);
  }, [on, blocked, rate, router, offHref]);
  if (blocked) {
    return (
      <span className="lg-live lg-live--off" title={blocked} aria-disabled="true">
        Live
      </span>
    );
  }
  return (
    <span className="lg-live-wrap">
      <Link className={`lg-live${on ? " lg-live--on" : ""}`} href={on ? offHref : onHref} scroll={false} aria-pressed={on} title={on ? "Stop following the newest logs" : "Follow the newest logs, read again every 5 seconds"} onClick={() => setStopped("")}>
        Live
      </Link>
      {stopped && !on ? (
        <span className="lg-live-note" role="status">
          {stopped}
        </span>
      ) : null}
    </span>
  );
}
