"use client";

import Link from "next/link";
import { useEffect, useMemo, useRef, useState } from "react";
import type { TraceLog } from "@/lib/identity";
import { traceHref } from "@/lib/traces";
import { type WaterfallNode, durationText, spanExceptions, spanLogs, timeBreakdown } from "@/lib/waterfall";
import { CopyValue } from "../copy-value";
import { ExceptionView, KvTable, LogDetail, type SpanFinding } from "../explore/request-panel";
import { Icon } from "../icons";

type SpanNode = Extract<WaterfallNode, { kind: "span" }>;

/** Collapsible sections of the drawer, open by default. */
function Section({ title, count, action, children, open: initial = true }: { title: string; count?: number; action?: React.ReactNode; children: React.ReactNode; open?: boolean }) {
  const [open, setOpen] = useState(initial);
  return (
    <section className={`sd-sec${open ? " is-open" : ""}`}>
      <div className="sd-sec__head">
        <button type="button" className="sd-sec__toggle" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
          <span className="sd-sec__chev" aria-hidden="true" />
          {title}
          {count !== undefined ? <span className="sd-sec__count">{count}</span> : null}
        </button>
        {action}
      </div>
      {open ? <div className="sd-sec__body">{children}</div> : null}
    </section>
  );
}

/**
 * The selected span, docked to the right of the waterfall (40%, at least 400px): its op and
 * service, its duration, its exceptions and performance findings, where its time went, then its
 * attributes (searchable), logs, events and links.
 */
export function SpanDrawer({
  project,
  traceId,
  node,
  origin,
  logs,
  logsHref,
  findings,
  onClose,
}: {
  project: string;
  traceId: string;
  node: SpanNode;
  origin: number;
  logs: TraceLog[];
  logsHref: string | null;
  findings: SpanFinding[];
  onClose: () => void;
}) {
  const s = node.span;
  const [filter, setFilter] = useState("");
  const head = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    head.current?.focus({ preventScroll: true });
  }, [node.id]);
  const exceptions = spanExceptions(s);
  const parts = useMemo(() => timeBreakdown(node), [node]);
  const attrs = Object.entries(s.attributes ?? {}).sort(([a], [b]) => a.localeCompare(b));
  const shown = filter.trim() ? attrs.filter(([k, v]) => `${k}\n${v}`.toLowerCase().includes(filter.trim().toLowerCase())) : attrs;
  const own = spanLogs(logs, s.span_id);
  const events = (s.events ?? []).filter((e) => e.name !== "exception");
  const links = s.links ?? [];
  const facts: [string, string][] = [
    ["Started", `+${durationText(node.start)}`],
    ["Kind", s.kind || "–"],
    ["Status", `${s.status || "unset"}${s.status_code ? ` · ${s.status_code}` : ""}`],
  ];
  if (s.status_message) facts.push(["Status message", s.status_message]);
  return (
    <aside className="sd" aria-label={`Span ${s.name}`}>
      <div className="sd-bar">
        <button type="button" className="sd-close" onClick={onClose}>
          <Icon name="x" />
          Close
        </button>
        <span className="sd-tab" title={node.description}>
          {node.description}
        </span>
      </div>
      <div className="sd-scroll">
        <header className="sd-head">
          <h2 className="sd-title" ref={head} tabIndex={-1}>
            Span
          </h2>
          <p className="sd-id">
            ID <CopyValue value={s.span_id} label="span id" />
          </p>
        </header>

        {exceptions.length || node.failed ? (
          <div className="sd-issue" role="note">
            <span className="sd-issue__mark" aria-hidden="true" />
            <div>
              <p className="sd-issue__title">{exceptions[0] ? `${exceptions[0].type || "Exception"}: ${exceptions[0].message}` : s.status_message || "This span failed"}</p>
              <p className="sd-issue__meta">
                {exceptions.length > 1 ? `${exceptions.length} exceptions in this span` : exceptions.length ? "Raised in this span" : `Status ${s.status || "error"}${s.status_code ? ` · ${s.status_code}` : ""}`}
              </p>
            </div>
          </div>
        ) : null}
        {findings.map((f) => (
          <div key={f.label} className="sd-issue sd-issue--perf" role="note">
            <div>
              <p className="sd-issue__title">{f.label}</p>
              <p className="sd-issue__meta">{f.text}</p>
            </div>
            {f.href ? (
              <Link className="sd-link" href={f.href} prefetch={false}>
                Open issue
              </Link>
            ) : null}
          </div>
        ))}

        <div className="sd-high">
          <p className="sd-high__op">
            <code>{node.op}</code>
            {s.service_name ? ` · ${s.service_name}` : ""}
          </p>
          <p className="sd-high__dur">{durationText(node.end - node.start)}</p>
          <p className="sd-high__desc">{node.description}</p>
          <dl className="sd-facts">
            {facts.map(([k, v]) => (
              <div key={k}>
                <dt>{k}</dt>
                <dd>{v}</dd>
              </div>
            ))}
          </dl>
          {parts.length > 1 ? (
            <div className="sd-parts">
              <p className="sd-parts__title">Where this span’s {durationText(node.end - node.start)} went</p>
              <ul>
                {parts.map((p) => (
                  <li key={p.label}>
                    <code>
                      {p.label}
                      {p.calls > 1 ? ` · ${p.calls} spans` : ""}
                    </code>
                    <span className="sd-parts__ms">{durationText(p.ms)}</span>
                    <span className="sd-meter" aria-hidden="true">
                      <span style={{ width: `${Math.round(p.share * 100)}%` }} />
                    </span>
                    <span className="sd-parts__pct">{Math.round(p.share * 100)}%</span>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </div>

        {exceptions.map((e, i) => (
          <Section key={`${e.type}${i}`} title={exceptions.length > 1 ? `Exception ${i + 1}` : "Exception"}>
            <ExceptionView label="Exception" payload={e.stacktrace} type={e.type} message={e.message} />
          </Section>
        ))}

        <Section title="Attributes" count={attrs.length}>
          {attrs.length ? (
            <>
              <label className="ah-search sd-filter">
                <Icon name="search" />
                <span className="sr-only">Search attributes</span>
                <input type="search" placeholder="Search attributes" value={filter} onChange={(e) => setFilter(e.target.value)} />
              </label>
              {shown.length ? <KvTable pairs={shown} label="Span attributes" /> : <p className="sd-empty">No attribute matches.</p>}
            </>
          ) : (
            <p className="sd-empty">This span reported no attributes.</p>
          )}
        </Section>

        <Section
          title="Logs"
          count={own.length}
          open={own.length > 0}
          action={
            logsHref ? (
              <Link className="sd-link" href={logsHref} prefetch={false}>
                Open in Logs
              </Link>
            ) : null
          }
        >
          {own.length ? (
            <ol className="sd-logs">
              {own.map((l, i) => (
                <li key={`${l.timestamp}#${i}`} className={`sd-log sd-log--${/^(error|critical|fatal)$/i.test(l.level) ? "error" : /^warn/i.test(l.level) ? "warn" : "plain"}`}>
                  <details>
                    <summary>
                      <span className="sd-log__at">+{durationText(Date.parse(l.timestamp) - origin)}</span>
                      <span className="sd-log__lvl">{l.level.toLowerCase()}</span>
                      <span className="sd-log__msg">{l.message}</span>
                    </summary>
                    <LogDetail log={l} inlineException />
                  </details>
                </li>
              ))}
            </ol>
          ) : (
            <p className="sd-empty">No logs were written in this span.</p>
          )}
        </Section>

        {events.length ? (
          <Section title="Events" count={events.length}>
            <ol className="sd-logs">
              {events.map((e, i) => (
                <li key={`${e.time}#${i}`} className="sd-log">
                  <span className="sd-log__at">+{durationText(Date.parse(e.time) - origin)}</span>
                  <code className="sd-log__msg">{e.name}</code>
                  {e.attributes && Object.keys(e.attributes).length ? <KvTable pairs={Object.entries(e.attributes)} label={`${e.name} attributes`} /> : null}
                </li>
              ))}
            </ol>
          </Section>
        ) : null}

        {links.length ? (
          <Section title="Links" count={links.length}>
            <ul className="sd-links">
              {links.map((l) => (
                <li key={`${l.trace_id}${l.span_id}`}>
                  {l.trace_id === traceId ? (
                    <code>span {l.span_id}</code>
                  ) : (
                    <Link href={`${traceHref(project, l.trace_id)}?span=${l.span_id}`} prefetch={false}>
                      <code>
                        trace {l.trace_id.slice(0, 8)}… span {l.span_id}
                      </code>
                    </Link>
                  )}
                </li>
              ))}
            </ul>
          </Section>
        ) : null}
      </div>
    </aside>
  );
}
