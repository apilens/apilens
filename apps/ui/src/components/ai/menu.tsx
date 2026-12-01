import Link from "next/link";
import type { ReactNode } from "react";
import { ATTRIBUTION_LABEL, type AiQuery, CALL_FILTERS, ESTIMATED_LABEL, aiHref } from "@/lib/ai-view";
import { Icon } from "../icons";
import { SidePanel } from "../shell/side-panel";
import { Item } from "../traffic/facet-item";
import { AiTimeRange } from "./time-range";
import "../explore/explore.css";
import "../traffic/traffic.css";

/**
 * The AI sidebar, Consumers' facet panel: Time Range, then Environment, and on the Calls tab the
 * calls' Outcome, Made in and Tokens. One value per section; picking one narrows the page to it,
 * again lets it go.
 */
export function AiMenu({ project, query: q, environments }: { project: string; query: AiQuery; environments: readonly string[] }) {
  const href = (patch: Partial<AiQuery>) => aiHref(project, { ...q, call: "", ...patch });
  const calls = q.tab === "calls";
  const any = Boolean(q.env || (calls && CALL_FILTERS.some((k) => q[k])));
  const cleared = { env: "", method: "", path: "", consumer: "", provider: "", model: "", status: "", attribution: "", estimated: false } as const;
  const envs = q.env && !environments.includes(q.env) ? [...environments, q.env] : environments;
  return (
    <SidePanel
      title="AI"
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
          <AiTimeRange project={project} query={q} />
          {envs.length > 0 ? (
            <Section title="Environment">
              <ul className="exf-list tr-flist">
                {envs.map((e) => (
                  <Item key={e} on={q.env === e} href={href({ env: q.env === e ? "" : e })} only={href({ env: e })} label={e} />
                ))}
              </ul>
            </Section>
          ) : null}
          {calls ? (
            <>
              <Section title="Outcome">
                <ul className="exf-list tr-flist">
                  <Item on={q.status === "ok"} href={href({ status: q.status === "ok" ? "" : "ok" })} only={href({ status: "ok" })} label="Succeeded" />
                  <Item on={q.status === "error"} href={href({ status: q.status === "error" ? "" : "error" })} only={href({ status: "error" })} label="Failed" />
                </ul>
              </Section>
              <Section title="Made in">
                <ul className="exf-list tr-flist">
                  {(Object.keys(ATTRIBUTION_LABEL) as (keyof typeof ATTRIBUTION_LABEL)[]).map((a) => (
                    <Item key={a} on={q.attribution === a} href={href({ attribution: q.attribution === a ? "" : a })} only={href({ attribution: a })} label={ATTRIBUTION_LABEL[a]} />
                  ))}
                </ul>
              </Section>
              <Section title="Tokens">
                <ul className="exf-list tr-flist">
                  <Item on={q.estimated} href={href({ estimated: !q.estimated })} only={href({ estimated: true })} label={ESTIMATED_LABEL} />
                </ul>
              </Section>
            </>
          ) : null}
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
