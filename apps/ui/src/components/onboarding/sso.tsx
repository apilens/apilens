"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { type SSOLookupResult, type SSOMatch, lookupSSO } from "@/lib/sso";

/** How long typing must pause before the domain is looked up (the lookup is rate-limited per IP). */
const LOOKUP_DELAY_MS = 350;

/**
 * The SSO lookup for the sign-in and sign-up email (#323). `email` is the typed address once it
 * is valid (else null); it is looked up after a short pause and the answer kept per address.
 * `match` is the answer for the current address (null while unknown, or when there is no SSO).
 */
export function useSSOLookup(email: string | null, next?: string) {
  const cache = useRef(new Map<string, Promise<SSOLookupResult>>());
  const [found, setFound] = useState<{ email: string; match: SSOMatch | null } | null>(null);

  // A new `next` changes every start URL, so earlier answers no longer apply.
  useEffect(() => {
    cache.current.clear();
    setFound(null);
  }, [next]);

  /** The answer for `addr`, from the cache or a fresh lookup. A failed lookup is not cached. */
  const resolve = useCallback(
    (addr: string): Promise<SSOLookupResult> => {
      const key = addr.toLowerCase();
      const hit = cache.current.get(key);
      if (hit) return hit;
      const pending = lookupSSO({ email: addr, next }).then((res) => {
        if (res.kind === "error") cache.current.delete(key);
        return res;
      });
      cache.current.set(key, pending);
      return pending;
    },
    [next],
  );

  useEffect(() => {
    if (!email) return;
    let live = true;
    const timer = setTimeout(() => {
      void resolve(email).then((res) => {
        if (live) setFound({ email: email.toLowerCase(), match: res.kind === "match" ? res.match : null });
      });
    }, LOOKUP_DELAY_MS);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [email, resolve]);

  /** Records a match learnt another way (a `sso_required` refusal of the email code). */
  const remember = useCallback((addr: string, match: SSOMatch) => {
    cache.current.set(addr.toLowerCase(), Promise.resolve({ kind: "match", match }));
    setFound({ email: addr.toLowerCase(), match });
  }, []);

  const match = email && found?.email === email.toLowerCase() ? found.match : null;
  return { match, resolve, remember };
}
