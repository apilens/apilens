"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { LIVE_MAX_MS, LIVE_POLL_MS } from "@/lib/logs";

/**
 * On an empty Logs page: looks for the first log every few seconds while the tab is shown, for up to
 * ten minutes, so the page fills on its own once the SDK sends one.
 */
export function WaitForLogs() {
  const router = useRouter();
  const [gave, setGave] = useState(false);
  useEffect(() => {
    const started = Date.now();
    const id = window.setInterval(() => {
      if (Date.now() - started > LIVE_MAX_MS) {
        window.clearInterval(id);
        setGave(true);
        return;
      }
      if (document.visibilityState === "visible") router.refresh();
    }, LIVE_POLL_MS);
    return () => window.clearInterval(id);
  }, [router]);
  return (
    <span className="lg-wait" role="status">
      {gave ? "Stopped looking after 10 minutes: reload the page to look again." : "Waiting for the first log: this page checks every 5 seconds."}
    </span>
  );
}
