import { redirect } from "next/navigation";
import { connectPath } from "@/lib/landing";

// Connect an app moved under Apps (`/project/<p>/apps/new`); old links and bookmarks land there,
// with their step, app, environment and framework.
export default async function OldConnectPage({ params, searchParams }: { params: Promise<{ project: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { project } = await params;
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(await searchParams)) for (const x of Array.isArray(v) ? v : v === undefined ? [] : [v]) sp.append(k, x);
  const q = sp.toString();
  redirect(`${connectPath(project)}${q ? `?${q}` : ""}`);
}
