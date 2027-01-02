"use client";

import { useEffect } from "react";
import { settlePending } from "@/lib/last-signin";

/** Finishes recording a Google or SSO sign-in after the redirect. */
export function SignInRecorder() {
  useEffect(() => settlePending(), []);
  return null;
}
