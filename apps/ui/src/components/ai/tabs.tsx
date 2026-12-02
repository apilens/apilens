import Link from "next/link";
import { type AiQuery, type AiTab, aiHref } from "@/lib/ai-view";

const TABS: { tab: AiTab; label: string }[] = [
  { tab: "overview", label: "Overview" },
  { tab: "calls", label: "Calls" },
  { tab: "sessions", label: "Sessions" },
  { tab: "models", label: "Models" },
  { tab: "tools", label: "Tools & agents" },
];

/** The AI view's pages under its scope: Overview, Calls (with its filters), Sessions, Models and Tools & agents. Links, so each is a URL. */
export function AiTabs({ project, query: q }: { project: string; query: AiQuery }) {
  return (
    <nav className="ai-tabs" aria-label="AI">
      {TABS.map((t) => (
        <Link
          key={t.tab}
          className="ai-tabs__tab"
          href={t.tab === "calls" ? aiHref(project, { ...q, tab: "calls", call: "" }) : aiHref(project, { range: q.range, from: q.from, to: q.to, env: q.env, app: q.app, tab: t.tab })}
          aria-current={q.tab === t.tab ? "page" : undefined}
          scroll={false}
          prefetch={false}
        >
          {t.label}
        </Link>
      ))}
    </nav>
  );
}
