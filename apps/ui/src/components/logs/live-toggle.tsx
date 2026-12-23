"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useId, useRef, useState } from "react";
import { LIVE_MAX_MS, LIVE_MAX_RATE, LIVE_POLL_MS } from "@/lib/logs";

/**
 * Live: while on, the page reads the newest logs again every few seconds, while the tab is shown.
 * It stops itself, saying why, after ten minutes or when logs arrive faster than they can be read;
 * it cannot start on an older page or a fixed window (`blocked` says why). A switch: on or off is
 * its checked state, and a blocked switch stays focusable with the reason as its description.
 */
export function LiveToggle({ on, onHref, offHref, blocked, rate }: { on: boolean; onHref: string; offHref: string; blocked: string; rate: number }) {
  const router = useRouter();
  const [stopped, setStopped] = useState("");
  const reasonId = useId();
  // When Live was turned on: a refresh that brings a new rate must not restart the 10 minutes.
  const startedAt = useRef(0);
  useEffect(() => {
    startedAt.current = on && !blocked ? Date.now() : 0;
  }, [on, blocked]);
  useEffect(() => {
    if (!on || blocked) return;
    if (rate > LIVE_MAX_RATE) {
      setStopped(`Live stopped: more than ${LIVE_MAX_RATE} logs a second arrive. Narrow the search to follow them.`);
      router.replace(offHref, { scroll: false });
      return;
    }
    const id = window.setInterval(() => {
      if (Date.now() - (startedAt.current || Date.now()) > LIVE_MAX_MS) {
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
      <>
        <button type="button" className="lg-live lg-live--off" role="switch" aria-checked="false" aria-disabled="true" aria-describedby={reasonId} title={blocked}>
          Live
        </button>
        <span id={reasonId} hidden>
          {blocked}
        </span>
      </>
    );
  }
  return (
    <span className="lg-live-wrap">
      <Link
        className={`lg-live${on ? " lg-live--on" : ""}`}
        href={on ? offHref : onHref}
        scroll={false}
        role="switch"
        aria-checked={on}
        title={on ? "Stop following the newest logs" : "Follow the newest logs, read again every 5 seconds"}
        onClick={() => setStopped("")}
        onKeyDown={(e) => {
          // A switch toggles on Space too, where a link would scroll the page.
          if (e.key !== " ") return;
          e.preventDefault();
          e.currentTarget.click();
        }}
      >
        Live
      </Link>
      {stopped && !on ? (
        <span className="ah-pop ah-pop--tip lg-live-note" role="status">
          {stopped}
        </span>
      ) : null}
    </span>
  );
}
