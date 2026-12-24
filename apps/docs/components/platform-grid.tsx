"use client";
import { Blocks, ChevronRight, Search } from "lucide-react";
import Link from "next/link";
import { useId, useState } from "react";
import type { Platform } from "@/lib/platforms";

function PlatformIcon({ platform }: { platform: Platform }) {
  if (!platform.icon) return <Blocks className="size-5 shrink-0 text-fd-muted-foreground" aria-hidden />;
  return (
    <svg viewBox="0 0 24 24" className="size-5 shrink-0" aria-hidden fill={platform.icon.color}>
      <path d={platform.icon.path} />
    </svg>
  );
}

const matches = (text: string, query: string) => text.toLowerCase().includes(query);

export function PlatformGrid({ platforms }: { platforms: Platform[] }) {
  const searchId = useId();
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState<string | null>(null);
  const q = query.trim().toLowerCase();

  const shown = platforms
    .map((p) => {
      if (!q || matches(p.name, q)) return { platform: p, frameworks: p.frameworks };
      const frameworks = p.frameworks.filter((f) => matches(f.name, q));
      return frameworks.length ? { platform: p, frameworks } : null;
    })
    .filter((row) => row !== null);

  return (
    <section aria-labelledby={`${searchId}-title`}>
      <div className="mb-6 flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h2 id={`${searchId}-title`} className="text-xl font-semibold">
            Pick your SDK
          </h2>
          <p className="mt-1 text-fd-muted-foreground">
            Follow its setup guide to send your first requests.
          </p>
        </div>
        <label htmlFor={searchId} className="relative block sm:w-72">
          <span className="sr-only">Search SDKs and frameworks</span>
          <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-fd-muted-foreground" />
          <input
            id={searchId}
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search SDKs and frameworks"
            className="w-full rounded-lg border bg-fd-background py-2 pr-3 pl-9 text-sm outline-none placeholder:text-fd-muted-foreground focus-visible:ring-2 focus-visible:ring-fd-ring"
          />
        </label>
      </div>

      {shown.length === 0 ? (
        <p className="rounded-lg border px-4 py-6 text-center text-sm text-fd-muted-foreground">
          No SDK or framework matches “{query.trim()}”. Any stack can send data with the{" "}
          <Link href="/ingest/ingest-api" className="text-fd-foreground underline underline-offset-4">
            Ingest API
          </Link>
          .
        </p>
      ) : (
        <ul className="grid gap-3 md:grid-cols-2">
          {shown.map(({ platform, frameworks }) => {
            const row =
              "flex w-full items-center gap-3 px-4 py-3.5 text-left font-medium transition-colors hover:bg-fd-accent/60";
            if (platform.href) {
              return (
                <li key={platform.id} className="self-start rounded-lg border">
                  <Link href={platform.href} className={`${row} rounded-lg`}>
                    <PlatformIcon platform={platform} />
                    {platform.name}
                  </Link>
                </li>
              );
            }
            const expanded = open === platform.id || q.length > 0;
            const panelId = `${searchId}-${platform.id}`;
            return (
              <li key={platform.id} className="self-start overflow-hidden rounded-lg border">
                <button
                  type="button"
                  aria-expanded={expanded}
                  aria-controls={panelId}
                  onClick={() => setOpen(open === platform.id ? null : platform.id)}
                  className={row}
                >
                  <PlatformIcon platform={platform} />
                  <span className="flex-1">{platform.name}</span>
                  <ChevronRight
                    className={`size-4 text-fd-muted-foreground transition-transform duration-150 ${expanded ? "rotate-90" : ""}`}
                  />
                </button>
                {expanded ? (
                  <ul id={panelId} className="border-t py-1.5">
                    {frameworks.map((f) => (
                      <li key={f.href}>
                        <Link
                          href={f.href}
                          className="block py-2 pr-4 pl-12 text-sm text-fd-muted-foreground transition-colors hover:bg-fd-accent/60 hover:text-fd-foreground"
                        >
                          {f.name}
                        </Link>
                      </li>
                    ))}
                  </ul>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}

      <p className={`mt-6 text-sm text-fd-muted-foreground ${shown.length === 0 ? "hidden" : ""}`}>
        Writing your own client? Send requests straight to the{" "}
        <Link href="/ingest/ingest-api" className="text-fd-foreground underline underline-offset-4">
          Ingest API
        </Link>
        .
      </p>
    </section>
  );
}
