import { redirect } from "next/navigation";
import { getContext } from "@/lib/auth/server";
import { orgLanding } from "@/lib/landing";
import { ORG_ROOT } from "@/lib/routes";

// `/org` (no organization named): the organizations list, like `/`; onboarding without any.
export default async function OrgIndex() {
  redirect(orgLanding(await getContext(ORG_ROOT)));
}
