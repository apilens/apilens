import { redirect } from "next/navigation";

import { projectHref } from "@/lib/routes";

// Traffic was folded into Explore; old links and bookmarks land there.
export default async function TrafficPage({ params }: { params: Promise<{ project: string }> }) {
  const { project } = await params;
  redirect(projectHref(project, "explore"));
}
