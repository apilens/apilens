import type { Metadata } from "next";
import { tracesPage } from "./render";

export const metadata: Metadata = { title: "Traces" };

// The trace explorer: stored traces by filter and duration, all of it in the URL (render.tsx).
export default async function TracesPage({ params, searchParams }: { params: Promise<{ project: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  return tracesPage(await params, await searchParams, "traces");
}
