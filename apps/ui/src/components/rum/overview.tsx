import Link from "next/link";
import { keysPath } from "@/lib/api-keys";
import { formatCount } from "@/lib/first-data";
import type { RumOverview, RumOverviewPage, RumVitals } from "@/lib/identity";
import { RATING_LABEL, RUM_RANGES, RUM_RANGE_LABEL, type RumQuery, VITALS, type Vital, formatVital, ratingTone, rumHref, scoreRating, vitalRating } from "@/lib/rum";
import { EmptyState, ErrorState } from "../states";
import { StreamChoice, StreamHead, StreamSegments } from "../stream/stream";
import { SessionsChart } from "./sessions-chart";
import "../traffic/traffic.css";
import "./rum.css";

/** How the score is made, for its label's title. */
const SCORE_HINT = "0 to 100 from the p75 of each vital, weighted LCP 30, INP 30, CLS 15, FCP 15, TTFB 10. A vital scores 90 at its good threshold and 50 at its poor one.";

/**
 * The head of `/project/<project>/rum`, the Real users overview (ADR 0019): the title, then the
 * environment and the range, each a link. Rendered at once; the numbers under it stream in.
 */
export function RumOverviewHead({ project, query: q, environments }: { project: string; query: RumQuery; environments: readonly string[] }) {
  return (
    <StreamHead
      title="Real users"
      lead="How your browser app did for the people using it: sessions, Core Web Vitals at the 75th percentile, and the pages to fix first."
      actions={
        <>
          {environments.length > 0 ? <StreamChoice label="Environment" options={[{ key: "", text: "All", href: rumHref(project, q, { env: "" }), current: q.env === "" }, ...environments.map((e) => ({ key: e, text: e, href: rumHref(project, q, { env: e }), current: q.env === e }))]} /> : null}
          <StreamSegments label="Range" options={RUM_RANGES.map((r) => ({ key: r, text: r, href: rumHref(project, q, { range: r }), current: q.range === r }))} />
        </>
      }
    />
  );
}

/**
 * The overview's numbers, summary first, as Traffic lays them out: one KPI strip (sessions, page
 * views, the score, each vital's p75 and the JavaScript errors), sessions over the range, then the
 * pages to fix first, full width. Only what needs work takes colour: a vital past its good threshold
 * (web-vitals), and the score under 90. `overview` is null when the API could not answer.
 */
export function RumOverviewBody({ project, query: q, overview }: { project: string; query: RumQuery; overview: RumOverview | null }) {
  const range = RUM_RANGE_LABEL[q.range];
  if (overview === null) {
    return (
      <div className="st-body">
        <ErrorState text="The overview couldn’t be loaded just now." href={rumHref(project, q)} />
      </div>
    );
  }
  const s = overview.summary;
  if (s.sessions === 0 && s.page_views === 0 && s.errors === 0) {
    return (
      <div className="st-body">
        <EmptyState>
          <b>No browser data yet</b> in the last {range}. Install <code>apilens-browser-sdk</code> in your web app and call <code>init</code> with a <Link href={keysPath(project)}>browser key</Link> (<code>apl_pub_…</code>) and
          your ingest endpoint: page views, web vitals, API calls and errors then show up here.
        </EmptyState>
      </div>
    );
  }
  return (
    <>
      <div className="st-body ro-body">
        <dl className="tr-strip ro-strip" aria-label={`The last ${range}`}>
          <Kpi label="Sessions" value={formatCount(s.sessions)} />
          <Kpi label="Page views" value={formatCount(s.page_views)} />
          {s.score === undefined ? (
            <Kpi label="Score" title={SCORE_HINT} value="–" aside="no vitals" />
          ) : (
            <Kpi label="Score" title={SCORE_HINT} value={String(s.score)} aside="/ 100" tone={ratingTone(scoreRating(s.score))} rating={RATING_LABEL[scoreRating(s.score)]} />
          )}
          {VITALS.map((v) => (
            <VitalKpi key={v.name} vital={v} vitals={s.vitals} />
          ))}
          <Kpi label="JS errors" title="Uncaught errors and unhandled rejections in the browser" value={formatCount(s.errors)} />
        </dl>
        <section className="ro-sec" aria-labelledby="ro-sessions">
          <div className="tr-sec__head">
            <h2 id="ro-sessions">Sessions</h2>
            <span className="tr-sec__meta">Last {range}, by the bucket of each session’s first event</span>
          </div>
          <SessionsChart points={overview.points} range={q.range} />
        </section>
      </div>
      <section className="ro-pages" aria-labelledby="ro-pages">
        <div className="tr-sec__head ro-pages__head">
          <h2 id="ro-pages">Pages to fix first</h2>
          <span className="tr-sec__meta">The worst p75 vital, weighted by views</span>
        </div>
        {overview.pages.length === 0 ? (
          <p className="st-empty">No page views in the last {range}.</p>
        ) : (
          <div className="st-wrap">
            <PagesTable pages={overview.pages} />
          </div>
        )}
      </section>
    </>
  );
}

/** One KPI: its label, its value (coloured by `tone` only when it needs work) and an aside. */
function Kpi({ label, value, aside, title, tone, rating }: { label: string; value: string; aside?: string; title?: string; tone?: string; rating?: string }) {
  return (
    <div className="tr-strip__item">
      <dt title={title}>{label}</dt>
      <dd>
        <span className={tone}>{value}</span>
        {aside ? <span className="tr-strip__aside">{aside}</span> : null}
        {rating && tone ? <span className="st-sr-text">{rating}</span> : null}
      </dd>
    </div>
  );
}

function VitalKpi({ vital: v, vitals }: { vital: Vital; vitals: RumVitals }) {
  const value = vitals[v.key];
  if (value === undefined) return <Kpi label={v.name} title={v.title} value="–" aside="not reported" />;
  const rating = vitalRating(v.name, value);
  return <Kpi label={v.name} title={`${v.title}, p75`} value={formatVital(v.name, value)} aside="p75" tone={ratingTone(rating)} rating={RATING_LABEL[rating]} />;
}

/** A page's p75 of one vital in a cell, coloured when it needs work; its worst vital is marked. */
function VitalCell({ vital: v, page }: { vital: Vital; page: RumOverviewPage }) {
  const value = page.vitals[v.key];
  if (value === undefined) {
    return (
      <td className="st-num st-quiet" title="Not reported">
        –
      </td>
    );
  }
  const rating = vitalRating(v.name, value);
  const tone = ratingTone(rating);
  return (
    <td className={`st-num${tone ? ` ${tone}` : ""}${page.worst === v.name && tone ? " ro-worst" : ""}`} title={RATING_LABEL[rating]}>
      {formatVital(v.name, value)}
    </td>
  );
}

/** A page's score, coloured under 90. */
function ScoreCell({ score }: { score: number | undefined }) {
  if (score === undefined) return <td className="st-num st-quiet">–</td>;
  const rating = scoreRating(score);
  const tone = ratingTone(rating);
  return (
    <td className={`st-num${tone ? ` ${tone}` : ""}`} title={RATING_LABEL[rating]}>
      {score}
    </td>
  );
}

/** The core three vitals: the table's columns, the KPI strip has all five. */
const CORE = VITALS.filter((v) => v.name === "LCP" || v.name === "INP" || v.name === "CLS");

/**
 * Pages to fix first, in the API's order. A row is not a link: there is no page of one page, and
 * the session replay list cannot be filtered by page.
 */
function PagesTable({ pages }: { pages: RumOverviewPage[] }) {
  return (
    <table className="st-table ro-table">
      <thead>
        <tr>
          <th scope="col">Page</th>
          <th scope="col" className="st-num">
            Views
          </th>
          {CORE.map((v) => (
            <th key={v.name} scope="col" className="st-num" title={`${v.title}, p75`}>
              {v.name} p75
            </th>
          ))}
          <th scope="col" className="st-num">
            Errors
          </th>
          <th scope="col" className="st-num" title={SCORE_HINT}>
            Score
          </th>
        </tr>
      </thead>
      <tbody>
        {pages.map((p) => (
          <tr key={p.page}>
            <th scope="row">
              <span className="rm-view">{p.page || "(unnamed)"}</span>
            </th>
            <td className="st-num">{formatCount(p.views)}</td>
            {CORE.map((v) => (
              <VitalCell key={v.name} vital={v} page={p} />
            ))}
            <td className="st-num">{formatCount(p.errors)}</td>
            <ScoreCell score={p.score} />
          </tr>
        ))}
      </tbody>
    </table>
  );
}
