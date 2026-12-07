import Link from "next/link";
import { type TracesQuery, type TracesTab, tracesHref } from "@/lib/traces";

const TABS: { tab: TracesTab; label: string }[] = [
  { tab: "traces", label: "Traces" },
  { tab: "dependencies", label: "Dependencies" },
];

/** The Traces view's pages under its scope: the stored traces, and what the requests call. Links, so each is a URL. */
export function TracesTabs({ project, query: q }: { project: string; query: TracesQuery }) {
  return (
    <nav className="ai-tabs" aria-label="Traces">
      {TABS.map((t) => (
        <Link key={t.tab} className="ai-tabs__tab" href={tracesHref(project, { ...q, tab: t.tab, dep: "" })} aria-current={q.tab === t.tab ? "page" : undefined} scroll={false} prefetch={false}>
          {t.label}
        </Link>
      ))}
    </nav>
  );
}
