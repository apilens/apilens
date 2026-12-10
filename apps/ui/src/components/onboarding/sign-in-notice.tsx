"use client";

import { type SignInNotice, withoutNoticeParams } from "@/lib/sign-in-notice";
import { Notice } from "./auth-primitives";

/**
 * The dismissible notice above the sign-in form (an error tone is announced as an alert, the
 * others politely). Dismissing also drops `?error=`/`?reason=` from the URL, so a reload does
 * not bring it back.
 */
export function SignInNoticeBanner({ notice }: { notice: SignInNotice }) {
  const dismiss = () => {
    try {
      window.history.replaceState(window.history.state, "", withoutNoticeParams(window.location.href));
    } catch {
      // Some embedded browsers refuse replaceState; the notice is hidden either way.
    }
  };
  return (
    <Notice tone={notice.tone} code={notice.code} onDismiss={dismiss}>
      {notice.text}
    </Notice>
  );
}
