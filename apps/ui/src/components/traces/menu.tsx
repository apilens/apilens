import Link from "next/link";
import type { ReactNode } from "react";
import { DEFAULT_SPAN_SORT, DEPENDENCY_KINDS, KIND_LABEL, MIN_DURATIONS, SPAN_SORTS, TRACE_KINDS, TRACE_KIND_LABEL, type TracesQuery, endpointRows, hasListFilter, tracesHref } from "@/lib/traces";
import type { EndpointTraffic } from "@/lib/identity";
import { formatLatency } from "@/lib/traffic";
import { Icon } from "../icons";
import { SidePanel } from "../shell/side-panel";
import { Item } from "../traffic/facet-item";
import { SearchableList } from "../traffic/searchable-list";
import { TracesTimeRange } from "./time-range";
import "../explore/explore.css";
import "../traffic/traffic.css";

/**
 * The Traces sidebar, the AI view's facet panel: Time Range, then Environment and Endpoint (the
 * scope's busiest, searchable; not under a span search, which reads every endpoint's spans); on Traces what a
 * trace must contain (a call to a kind of dependency, an AI call), then what started the trace
 * (a request, a job, neither), the traces' Outcome,
 * Duration and Order (under a span search: the kind of call the span makes, and its order); on
 * Dependencies the Kind; on Spans the span Kind (`spanKinds`: those of the listed spans) and the
 * Order. One value per section; picking
 * one narrows the page to it, again lets it go.
 */
export function TracesMenu({
  project,
  query: q,
  environments,
  endpoints,
  spanKinds = [],
}: {
  project: string;
  query: TracesQuery;
  environments: readonly string[];
  /** The scope's endpoints with their requests; null when they could not be read. */
  endpoints?: readonly Pick<EndpointTraffic, "method" | "path" | "requests">[] | null;
  spanKinds?: readonly string[];
}) {
  const href = (patch: Partial<TracesQuery>) => tracesHref(project, { ...q, dep: "", ...patch });
  const list = q.tab === "traces";
  const spans = q.tab === "spans";
  // A span search finds traces by a span, so the filters on a trace as a whole do not apply to it.
  const search = list && Boolean(q.span);
  const any = Boolean(q.env || q.method || q.path || (list ? hasListFilter(q) || q.span || q.sort !== "latest" : spans ? q.spanKind || q.spanQuery || q.spanSort !== DEFAULT_SPAN_SORT : q.kind));
  const cleared = { env: "", method: "", path: "", consumer: "", status: "", min: 0, max: 0, sort: "latest", kind: "", spanKind: "", depKind: "", depSystem: "", depTarget: "", ai: false, traceKind: "", span: "", spanQuery: "", spanSort: DEFAULT_SPAN_SORT } as const;
  const eps = endpointRows(project, q, endpoints);
  const envs = q.env && !environments.includes(q.env) ? [...environments, q.env] : environments;
  return (
    <SidePanel
      title="Traces"
      actions={
        any ? (
          <Link className="exf-reset" href={href(cleared)} scroll={false} prefetch={false}>
            Reset
          </Link>
        ) : null
      }
    >
      <div className="exf" role="region" aria-label="Filters">
        <div className="exf-scroll">
          <TracesTimeRange project={project} query={q} />
          {envs.length > 0 ? (
            <Section title="Environment">
              <ul className="exf-list tr-flist">
                {envs.map((e) => (
                  <Item key={e} on={q.env === e} href={href({ env: q.env === e ? "" : e })} only={href({ env: e })} label={e} />
                ))}
              </ul>
            </Section>
          ) : null}
          {search ? null : (
            <Section title="Endpoint">
              {eps.length > 0 ? <SearchableList label="endpoints" rows={eps} /> : <p className="tr-fnote">{endpoints === null ? "The endpoints could not be loaded." : "No requests in this range."}</p>}
            </Section>
          )}
          {list ? (
            <Section title={search ? "Span calls" : "Contains"}>
              <ul className="exf-list tr-flist">
                {DEPENDENCY_KINDS.map((k) => (
                  <Item
                    key={k}
                    on={q.depKind === k}
                    href={href(q.depKind === k ? { depKind: "", depSystem: "", depTarget: "" } : { depKind: k, depSystem: "", depTarget: "" })}
                    only={href({ depKind: k, depSystem: "", depTarget: "", ai: false, spanKind: "" })}
                    label={`${KIND_LABEL[k]} call`}
                  />
                ))}
                {search ? null : <Item on={q.ai} href={href({ ai: !q.ai })} only={href({ ai: true, depKind: "", depSystem: "", depTarget: "", spanKind: "" })} label="AI call" />}
              </ul>
            </Section>
          ) : null}
          {list && search ? (
            <Section title="Order">
              <ul className="exf-list tr-flist">
                <Item on={q.sort === "latest"} href={href({ sort: q.sort === "latest" ? "slowest" : "latest" })} only={href({ sort: "latest" })} label="Latest match first" />
              </ul>
            </Section>
          ) : list ? (
            <>
              <Section title="Started by">
                <ul className="exf-list tr-flist">
                  {TRACE_KINDS.map((k) => (
                    <Item key={k} on={q.traceKind === k} href={href({ traceKind: q.traceKind === k ? "" : k })} only={href({ traceKind: k })} label={TRACE_KIND_LABEL[k]} />
                  ))}
                </ul>
              </Section>
              <Section title="Outcome">
                <ul className="exf-list tr-flist">
                  <Item on={q.status === "ok"} href={href({ status: q.status === "ok" ? "" : "ok" })} only={href({ status: "ok" })} label="No failed span" />
                  <Item on={q.status === "error"} href={href({ status: q.status === "error" ? "" : "error" })} only={href({ status: "error" })} label="Has a failed span" />
                </ul>
              </Section>
              <Section title="Duration">
                <ul className="exf-list tr-flist">
                  {MIN_DURATIONS.map((ms) => (
                    <Item key={ms} on={q.min === ms && !q.max} href={href(q.min === ms && !q.max ? { min: 0 } : { min: ms, max: 0 })} only={href({ min: ms, max: 0 })} label={`At least ${formatLatency(ms)}`} />
                  ))}
                </ul>
              </Section>
              <Section title="Order">
                <ul className="exf-list tr-flist">
                  <Item on={q.sort === "slowest"} href={href({ sort: q.sort === "slowest" ? "latest" : "slowest" })} only={href({ sort: "slowest" })} label="Slowest first" />
                </ul>
              </Section>
            </>
          ) : spans ? (
            <>
              {spanKinds.length > 0 ? (
                <Section title="Kind">
                  <ul className="exf-list tr-flist">
                    {spanKinds.map((k) => (
                      <Item key={k} on={q.spanKind === k} href={href({ spanKind: q.spanKind === k ? "" : k })} only={href({ spanKind: k })} label={k} />
                    ))}
                  </ul>
                </Section>
              ) : null}
              <Section title="Order">
                <ul className="exf-list tr-flist">
                  {SPAN_SORTS.map((s) => (
                    <Item key={s.sort} on={q.spanSort === s.sort} href={href({ spanSort: q.spanSort === s.sort ? DEFAULT_SPAN_SORT : s.sort })} only={href({ spanSort: s.sort })} label={s.label} />
                  ))}
                </ul>
              </Section>
            </>
          ) : (
            <Section title="Kind">
              <ul className="exf-list tr-flist">
                {DEPENDENCY_KINDS.map((k) => (
                  <Item key={k} on={q.kind === k} href={href({ kind: q.kind === k ? "" : k })} only={href({ kind: k })} label={KIND_LABEL[k]} />
                ))}
              </ul>
            </Section>
          )}
        </div>
      </div>
    </SidePanel>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <details className="exf-facet tr-facet" open>
      <summary className="exf-facet__head">
        <span className="exf-facet__title">
          <span className="tr-facet__btn">
            <span className="exf-facet__name">{title}</span>
            <Icon name="chevronDown" />
          </span>
        </span>
      </summary>
      <div className="exf-facet__body">{children}</div>
    </details>
  );
}
