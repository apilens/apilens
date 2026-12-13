import { createClient, noopClient } from "./client";
import type { RumClient, RumOptions } from "./types";

export type {
  CaptureErrorOptions,
  ErrorEvent,
  NavigationType,
  ReplayHandle,
  ReplayHost,
  ReplayIntegration,
  ResourceEvent,
  RumClient,
  RumEvent,
  RumOptions,
  ViewEvent,
  VitalEvent,
  VitalName,
} from "./types";
export { defaultViewName } from "./view-name";

let client: RumClient | undefined;

/**
 * Start real user monitoring for this page. Safe to call on the server (it
 * returns a client that does nothing) and safe to call twice (the first
 * client is returned). It never throws.
 */
export function init(options: RumOptions): RumClient {
  if (client) return client;
  if (typeof window === "undefined" || typeof document === "undefined") return noopClient;
  try {
    if (!options || !options.key || !options.endpoint) {
      console.warn("[apilens] init needs `key` and `endpoint`; nothing will be sent.");
      return noopClient;
    }
    const created: RumClient = createClient(options, () => {
      // A client that was shut down earlier must not take a newer one with it.
      if (client === created) client = undefined;
    });
    client = created;
    return created;
  } catch (err) {
    if (options && options.debug) console.debug("[apilens] init failed", err);
    return noopClient;
  }
}
