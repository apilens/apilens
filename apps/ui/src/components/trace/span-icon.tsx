import type { LightSpan } from "@/lib/identity";
import { FilterIcon } from "../explore/filter-icons";

// The shapes the shared icon sets lack: Lucide (ISC), 24px grid, drawn by .cp-ic like them.
const SHAPES = {
  server: (
    <>
      <rect width="20" height="8" x="2" y="2" rx="2" />
      <rect width="20" height="8" x="2" y="14" rx="2" />
      <path d="M6 6h.01" />
      <path d="M6 18h.01" />
    </>
  ),
  external: (
    <>
      <path d="M15 3h6v6" />
      <path d="M10 14 21 3" />
      <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
    </>
  ),
  list: (
    <>
      <path d="M8 6h13" />
      <path d="M8 12h13" />
      <path d="M8 18h13" />
      <path d="M3 6h.01" />
      <path d="M3 12h.01" />
      <path d="M3 18h.01" />
    </>
  ),
};

type Name = keyof typeof SHAPES | "database" | "code";
const BY_DEPENDENCY: Record<string, Name> = { db: "database", cache: "database", http: "external", queue: "list" };
const BY_KIND: Record<string, Name> = { server: "server", client: "external", producer: "list", consumer: "list" };

/** What a span does, as an icon: what it calls, else its kind, else code of the app. */
export function SpanIcon({ span }: { span: Pick<LightSpan, "dep_kind" | "kind"> }) {
  const name = BY_DEPENDENCY[span.dep_kind] ?? BY_KIND[span.kind] ?? "code";
  if (name === "database" || name === "code") return <FilterIcon name={name} />;
  return (
    <svg className="cp-ic" viewBox="0 0 24 24" aria-hidden="true">
      {SHAPES[name]}
    </svg>
  );
}
