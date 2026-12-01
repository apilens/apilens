// The AI view (ADR 0011): what the project's LLM calls cost in a range, and the models, endpoints
// and users that spent it. Pure helpers (URL state, copy), unit-tested in ai-view.test.ts.
import { type ConsumersQuery, parseConsumersQuery } from "./consumers";
import type { AiOverview } from "./identity";
import { projectHref } from "./routes";
import { envParam } from "./scope-defaults";

/** The page's state, all of it in the URL: `?range=&from=&to=&env=&app=`, read as the Consumers page reads them. */
export type AiQuery = Pick<ConsumersQuery, "range" | "from" | "to" | "env" | "app">;

type SearchParams = Record<string, string | string[] | undefined>;

export function parseAiQuery(params: SearchParams): AiQuery {
  const { range, from, to, env, app } = parseConsumersQuery(params);
  return { range, from, to, env, app };
}

/** The page URL for `q` (a range always goes in; an env given is written, "" as `all`, as on Traffic). */
export function aiHref(project: string, q: Partial<AiQuery>): string {
  const p = new URLSearchParams();
  if (q.range) p.set("range", q.range);
  if (q.from && q.to) {
    p.set("from", q.from);
    p.set("to", q.to);
  }
  if (q.env !== undefined) p.set("env", envParam(q.env));
  if (q.app) p.set("app", q.app);
  const s = p.toString();
  return `${projectHref(project, "ai")}${s ? `?${s}` : ""}`;
}

/** A latency: `420 ms`, `1.2 s`, `–` when there is none. */
export function formatMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return "–";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} s`;
}

/**
 * What the cost leaves out, in a sentence: `4 calls to models without a known price are not in
 * any cost: acme-llm (3), nobody-model (1).` Empty when every call was priced.
 */
export function unpricedNote(unpriced: AiOverview["unpriced"]): string {
  const calls = unpriced.reduce((n, u) => n + u.calls, 0);
  if (calls === 0) return "";
  const listed = unpriced.slice(0, 5).map((u) => `${u.model} (${u.calls})`);
  const more = unpriced.length > 5 ? `, and ${unpriced.length - 5} more` : "";
  return `${calls} ${calls === 1 ? "call" : "calls"} to models without a known price ${calls === 1 ? "is" : "are"} not in any cost: ${listed.join(", ")}${more}.`;
}
