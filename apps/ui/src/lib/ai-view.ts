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

/**
 * What the cost leaves out, in a sentence: `4 calls to models without a known price are not in
 * any cost: acme-llm (3), nobody-model (1).` `calls` is every unpriced call (totals.unpriced_calls);
 * the list names at most five models, and "and others" when more calls than those listed. Empty
 * when every call was priced.
 */
export function unpricedNote(unpriced: AiOverview["unpriced"], calls: number): string {
  if (calls === 0) return "";
  const shown = unpriced.slice(0, 5);
  const listed = shown.map((u) => `${u.model} (${u.calls})`);
  const more = shown.reduce((n, u) => n + u.calls, 0) < calls ? (listed.length ? ", and others" : "") : "";
  return `${calls} ${calls === 1 ? "call" : "calls"} to models without a known price ${calls === 1 ? "is" : "are"} not in any cost: ${listed.join(", ") || "models not listed"}${more}.`;
}
