import type { AiQuery } from "@/lib/ai-view";
import type { AiCalls, AiModels, AiOverview } from "@/lib/identity";
import type { SearchParams } from "@/lib/pagination";
import type { CallDrawer } from "@/lib/ai-view";
import { AiCallsView } from "./ai-calls";
import { AiModelsView } from "./ai-models";
import { AiOverviewView } from "./ai-overview";
import { AiTabs } from "./tabs";
import "../explore/explore.css";
import "../traffic/traffic.css";
import "./ai.css";

/** What the open tab read: its own answer (null when the API could not answer). */
export type AiData =
  | { tab: "overview"; overview: AiOverview | null }
  | { tab: "calls"; calls: AiCalls | null; drawer: CallDrawer | null }
  | { tab: "models"; models: AiModels | null };

/** The AI view: its tabs over the page's scope, then the open tab. */
export function AiView({ project, query: q, params, data }: { project: string; query: AiQuery; params: SearchParams; data: AiData }) {
  return (
    <div className="page tr ai">
      <AiTabs project={project} query={q} />
      {data.tab === "overview" ? (
        <AiOverviewView project={project} query={q} overview={data.overview} />
      ) : data.tab === "calls" ? (
        <AiCallsView project={project} query={q} params={params} calls={data.calls} drawer={data.drawer} />
      ) : (
        <AiModelsView project={project} query={q} models={data.models} />
      )}
    </div>
  );
}
