import { type AiQuery, pricingDegradedNote } from "@/lib/ai-view";
import type { AiCalls, AiModels, AiOverview, AiSession, AiSessions, AiToolsAgents } from "@/lib/identity";
import type { SearchParams } from "@/lib/pagination";
import type { CallDrawer } from "@/lib/ai-view";
import { AiCallsView } from "./ai-calls";
import { AiModelsView } from "./ai-models";
import { AiOverviewView } from "./ai-overview";
import { AiSessionView, AiSessionsView } from "./ai-sessions";
import { AiToolsAgentsView } from "./ai-tools-agents";
import { AiTabs } from "./tabs";
import "../explore/explore.css";
import "../traffic/traffic.css";
import "./ai.css";

/** What the open tab read: its own answer (null when the API could not answer). */
export type AiData =
  | { tab: "overview"; overview: AiOverview | null }
  | { tab: "calls"; calls: AiCalls | null; drawer: CallDrawer | null }
  | { tab: "sessions"; list: AiSessions | null }
  | { tab: "session"; session: AiSession | 404 | null; drawer: CallDrawer | null }
  | { tab: "models"; models: AiModels | null }
  | { tab: "tools"; tools: AiToolsAgents | null };

/** The AI view: its tabs over the page's scope, then the open tab. */
export function AiView({ project, query: q, params, data }: { project: string; query: AiQuery; params: SearchParams; data: AiData }) {
  const read = data.tab === "overview" ? data.overview : data.tab === "calls" ? data.calls : data.tab === "sessions" ? data.list : data.tab === "session" ? data.session : data.tab === "tools" ? data.tools : data.models;
  const degraded = pricingDegradedNote(read);
  return (
    <div className="page tr ai">
      <AiTabs project={project} query={q} />
      {degraded ? (
        <p className="ai-note ai-degraded" role="status">
          {degraded}
        </p>
      ) : null}
      {data.tab === "overview" ? (
        <AiOverviewView project={project} query={q} overview={data.overview} />
      ) : data.tab === "calls" ? (
        <AiCallsView project={project} query={q} params={params} calls={data.calls} drawer={data.drawer} />
      ) : data.tab === "sessions" ? (
        <AiSessionsView project={project} query={q} params={params} list={data.list} />
      ) : data.tab === "session" ? (
        <AiSessionView project={project} query={q} session={data.session} drawer={data.drawer} />
      ) : data.tab === "tools" ? (
        <AiToolsAgentsView project={project} query={q} data={data.tools} />
      ) : (
        <AiModelsView project={project} query={q} models={data.models} />
      )}
    </div>
  );
}
