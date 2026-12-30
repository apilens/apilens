import type { Metadata } from "next";
import { tracesPage } from "../traces/render";

export const metadata: Metadata = { title: "Spans" };

// The Spans page: the trace explorer listing stored spans, one row each (traces/render.tsx).
export default async function SpansPage({ params, searchParams }: { params: Promise<{ project: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  return tracesPage(await params, await searchParams, "spans");
}
