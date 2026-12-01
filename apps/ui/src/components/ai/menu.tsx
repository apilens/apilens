import Link from "next/link";
import { type AiQuery, aiHref } from "@/lib/ai-view";
import { Icon } from "../icons";
import { SidePanel } from "../shell/side-panel";
import { Item } from "../traffic/facet-item";
import { AiTimeRange } from "./time-range";
import "../explore/explore.css";
import "../traffic/traffic.css";

/** The AI sidebar, Consumers' facet panel: Time Range, then Environment (one value; again lets it go). */
export function AiMenu({ project, query: q, environments }: { project: string; query: AiQuery; environments: readonly string[] }) {
  const href = (patch: Partial<AiQuery>) => aiHref(project, { ...q, ...patch });
  const envs = q.env && !environments.includes(q.env) ? [...environments, q.env] : environments;
  return (
    <SidePanel
      title="AI"
      actions={
        q.env ? (
          <Link className="exf-reset" href={href({ env: "" })} scroll={false} prefetch={false}>
            Reset
          </Link>
        ) : null
      }
    >
      <div className="exf" role="region" aria-label="Filters">
        <div className="exf-scroll">
          <AiTimeRange project={project} query={q} />
          {envs.length > 0 ? (
            <details className="exf-facet tr-facet" open>
              <summary className="exf-facet__head">
                <span className="exf-facet__title">
                  <span className="tr-facet__btn">
                    <span className="exf-facet__name">Environment</span>
                    <Icon name="chevronDown" />
                  </span>
                </span>
              </summary>
              <div className="exf-facet__body">
                <ul className="exf-list tr-flist">
                  {envs.map((e) => (
                    <Item key={e} on={q.env === e} href={href({ env: q.env === e ? "" : e })} only={href({ env: e })} label={e} />
                  ))}
                </ul>
              </div>
            </details>
          ) : null}
        </div>
      </div>
    </SidePanel>
  );
}
