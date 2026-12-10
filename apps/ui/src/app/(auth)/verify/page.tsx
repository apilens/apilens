import type { Metadata } from "next";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { Suspense } from "react";
import { LinkOpening, LinkProblem, SignedInAs } from "@/components/onboarding/link-landing";
import { Verify } from "@/components/onboarding/verify";
import { identity } from "@/lib/identity";
import { inviteJoin } from "@/lib/invite-accept";
import { type VerifyQuery, linkNext, verifyLanding } from "@/lib/magic-link";
import { componentSession } from "@/lib/server-session";

export const metadata: Metadata = { title: "Check your inbox", referrer: "no-referrer" };

/**
 * The code entry page (#315) and the magic-link landing (#316): with `?token=` the link is
 * exchanged on the server (`lib/magic-link.ts`), never in the browser.
 */
export default async function Page({ searchParams }: { searchParams: Promise<VerifyQuery> }) {
  const query = await searchParams;
  const landing = query.token || query.link ? await land(query) : ({ kind: "code" } as const);

  switch (landing.kind) {
    case "exchange":
      return <LinkOpening email={landing.email} location={landing.location} />;
    case "continue":
      redirect(landing.location);
    case "signed_in_as":
      return <SignedInAs current={landing.current} linkEmail={landing.linkEmail} continueTo={landing.continueTo} switchTo={landing.switchTo} />;
    case "problem":
      return <LinkProblem problem={landing.problem} email={landing.email} next={landing.next} />;
    default:
      // No address to check a code against: start over, on the server so it works without JS.
      if (!(typeof query.email === "string" && query.email.trim())) {
        const next = linkNext(query.next);
        redirect(next ? `/sign-in?${new URLSearchParams({ next })}` : "/sign-in");
      }
      return (
        <Suspense>
          <Verify invite={await inviteJoin(await headers(), linkNext(query.next))} />
        </Suspense>
      );
  }
}

async function land(query: VerifyQuery) {
  const session = await componentSession();
  return verifyLanding(query, {
    session: session.payload,
    me: () => session.call((o) => identity().me(o)),
  });
}
