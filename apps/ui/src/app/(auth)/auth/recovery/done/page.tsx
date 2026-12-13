import type { Metadata } from "next";
import { RecoveryDone } from "@/components/onboarding/recovery";
import { getContext } from "@/lib/auth/server";
import { RECOVERED_SETUP_PATH } from "@/lib/recovery-client";

export const metadata: Metadata = { title: "Two-factor is off" };

/**
 * Where a confirmed recovery lands (R9): signed in, two-factor off, every other session signed
 * out. Offers to set two-factor up again before going on.
 */
export default async function Page() {
  const { user } = await getContext(RECOVERED_SETUP_PATH);
  return <RecoveryDone user={user} />;
}
