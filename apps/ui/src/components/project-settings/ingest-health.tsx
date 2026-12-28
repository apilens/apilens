"use client";

import { useRouter } from "next/navigation";
import { ChartAnnounce, ChartTooltip, type TooltipRow } from "@/components/charts/chart-tooltip";
import { useChartHover } from "@/components/charts/use-chart-hover";
import { relativeTime } from "@/lib/api-keys";
import { pointX, tooltipText } from "@/lib/chart-hover";
import type { AppHealthStatus, AppIngestStats, AppUsageTotals, IngestCounts, IngestDay, NamedApp } from "@/lib/identity";
import {
  EDGE_COUNTERS,
  INGEST_DAYS,
  INGEST_RUNBOOK,
  type SdkDropRow,
  counterShare,
  dayBars,
  daysSummary,
  dropReasons,
  dropSummary,
  formatCount,
  ingestPath,
  plural,
  sdkDropRows,
  sdkLine,
  shortenedRecords,
} from "@/lib/ingest-health";
import { formatDay } from "@/lib/passkey-settings";
import { useTimeZone } from "@/lib/time-zone-context";
import { SettingRow, SettingsCard, SettingsEmpty, SettingsTable, StatTile, StatTiles } from "../settings/settings";
import "../security/security.css";
import "./ingest-health.css";

/** What the page loaded: each part is null when the API could not answer. */
export interface IngestLoad {
  apps: NamedApp[] | null;
  /** The app on screen: `?app=`, else the project's first; null without apps. */
  app: NamedApp | null;
  /** `off` when this install keeps no ingest counters (the API answers 503). */
  stats: AppIngestStats | "off" | null;
  status: AppHealthStatus | null;
  /** Each listed app's status by app id (SDK drops, last seen); null where the API could not answer. */
  statuses: Record<string, AppHealthStatus | null>;
}

/**
 * The per-app part of `/project/<project>/settings/usage` (#602, formerly the Ingest health page):
 * a table of the project's apps over the page's window (`rows`, the usage's per-app totals; null
 * when the usage did not load), then for one app (`?app=`, picked from the table or the select)
 * what the ingest edge did with its records over the last 7 UTC days and what its SDKs dropped
 * before sending. Read-only for everyone who can view the project.
 */
export function AppHealth({
  project,
  projectName,
  load,
  rows,
  days,
}: {
  project: string;
  projectName: string;
  load: IngestLoad;
  rows: AppUsageTotals[] | null;
  days: number;
}) {
  const { apps, app } = load;
  return (
    <>
      <SettingsCard id="apps" title="Per app" description="Click an app for its daily counters and what its SDKs dropped.">
        {apps === null ? (
          <div className="st-card__body">
            <p className="pk-load-err" role="alert">
              Couldn’t load this project’s apps. Reload the page to try again.
            </p>
          </div>
        ) : app === null ? (
          <SettingsEmpty title="No apps yet">Ingest counters are kept per app. An app appears here once it is registered on {projectName}.</SettingsEmpty>
        ) : (
          <AppsTable project={project} apps={apps} current={app} rows={rows} statuses={load.statuses} days={days} />
        )}
      </SettingsCard>
      {apps && app ? (
        <>
          <EdgeCard project={project} apps={apps} app={app} stats={load.stats} />
          <SdkCard app={app} status={load.status} />
        </>
      ) : null}
    </>
  );
}

/** One row per app: its counters over the window, its SDK drops and when it was last seen. */
function AppsTable({
  project,
  apps,
  current,
  rows,
  statuses,
  days,
}: {
  project: string;
  apps: NamedApp[];
  current: NamedApp;
  rows: AppUsageTotals[] | null;
  statuses: Record<string, AppHealthStatus | null>;
  days: number;
}) {
  const tz = useTimeZone();
  const byId = new Map((rows ?? []).map((r) => [r.app_id, r]));
  const listed = new Set(apps.map((a) => a.id));
  // The project's apps first, then any app the usage counted that is no longer listed.
  const lines = [
    ...apps.map((a) => ({ id: a.id, slug: a.slug as string | null, name: a.slug, usage: byId.get(a.id) ?? null })),
    ...(rows ?? []).filter((r) => !listed.has(r.app_id)).map((r) => ({ id: r.app_id, slug: null, name: r.app, usage: r })),
  ];
  const count = (n: number | undefined) => (rows === null ? "–" : formatCount(n ?? 0));
  return (
    <SettingsTable
      label={`Apps, last ${days} days`}
      head={
        <tr>
          <th scope="col">App</th>
          <th scope="col" className="num">
            Accepted
          </th>
          <th scope="col" className="num">
            Rejected
          </th>
          <th scope="col" className="num">
            SDK drops
          </th>
          <th scope="col" className="num">
            Last seen
          </th>
        </tr>
      }
    >
      {lines.map((l) => {
        const status = statuses[l.id] ?? null;
        const drops = status?.sdk_stats?.dropped_records ?? null;
        const seen = status?.last_seen_at ? relativeTime(status.last_seen_at, tz) : status ? "Never" : "–";
        const on = l.id === current.id;
        return (
          <tr key={l.id} className={on ? "ih-on" : undefined}>
            <th scope="row" className="mono">
              {l.slug ? (
                <a className="ih-app" href={ingestPath(project, l.slug)} aria-current={on ? "true" : undefined}>
                  {l.name}
                </a>
              ) : (
                l.name
              )}
            </th>
            <td className="num">{count(l.usage?.accepted)}</td>
            <td className="num">{count(l.usage?.rejected)}</td>
            <td className={drops !== null && drops > 0 ? "num warn" : "num"}>{drops === null ? "–" : drops > 0 ? <><span aria-hidden="true">⚠ </span>{formatCount(drops)}</> : "0"}</td>
            <td className="num">{seen}</td>
          </tr>
        );
      })}
    </SettingsTable>
  );
}

function AppPicker({ project, apps, current }: { project: string; apps: NamedApp[]; current: NamedApp }) {
  const router = useRouter();
  return (
    <span className="st-input ih-pick">
      <select id="ih-app" aria-label="App" value={current.slug} onChange={(e) => router.push(ingestPath(project, e.target.value))}>
        {apps.map((a) => (
          <option key={a.id} value={a.slug}>
            {a.name === a.slug ? a.slug : `${a.name} (${a.slug})`}
          </option>
        ))}
      </select>
    </span>
  );
}

/** The edge counters; `sdkDropped` > 0 adds the SDK drops next to the server-side rejects (#927). */
function Tiles({ counts, sdkDropped }: { counts: IngestCounts; sdkDropped: number }) {
  return (
    <StatTiles>
      {EDGE_COUNTERS.flatMap((c) => [
        <StatTile key={c.key} label={c.label} value={formatCount(counts[c.key])} sub={counterShare(c.key, counts) ?? c.help} />,
        c.key === "rejected" && sdkDropped > 0 ? (
          <StatTile key="sdk_dropped" label="Dropped by the SDK" value={formatCount(sdkDropped)} sub="Lost before reaching the edge" tone="warn" />
        ) : null,
      ])}
    </StatTiles>
  );
}

/** The records the SDKs dropped before sending, by signal and reason, most first. */
function SdkDropTable({ rows }: { rows: SdkDropRow[] }) {
  return (
    <SettingsTable
      label="Dropped by the SDK, by reason"
      head={
        <tr>
          <th scope="col">Reason</th>
          <th scope="col" className="num">
            Signal
          </th>
          <th scope="col" className="num">
            Records
          </th>
        </tr>
      }
    >
      {rows.map((r) => (
        <tr key={r.key}>
          <th scope="row">
            {r.label}
            {r.label !== r.reason ? <code className="ih-code">{r.reason}</code> : null}
          </th>
          <td className="num">{r.signal}</td>
          <td className="num">{formatCount(r.count)}</td>
        </tr>
      ))}
    </SettingsTable>
  );
}

const CHART_W = 700;
const CHART_H = 120;
// Days are calendar dates the API buckets in UTC, so they read in UTC whatever the user's zone.
const dayTitle = (date: string) => formatDay(`${date}T00:00:00Z`, "UTC");

/**
 * Records received per day, oldest left: accepted with rejected stacked on top. Hovering, tapping
 * or arrowing through a day shows its four counters exactly (shared chart hover); the table below
 * has the same numbers for reading and copying.
 */
function DaysChart({ days }: { days: IngestDay[] }) {
  const n = days.length;
  const hover = useChartHover<HTMLDivElement>(n, "slot");
  const i = hover.index;
  const { top, bars } = dayBars(days, CHART_W, CHART_H);
  const title = i !== null ? dayTitle(days[i].date) : "";
  const rows: TooltipRow[] =
    i !== null
      ? EDGE_COUNTERS.map((c) => ({ label: c.label, value: formatCount(days[i][c.key]), swatch: c.key === "accepted" ? "ih-fill-acc" : c.key === "rejected" ? "ih-fill-rej" : undefined }))
      : [];
  if (n === 0) return null;
  return (
    <figure className="ih-chart">
      <figcaption className="ih-chart__head">
        <span className="ih-chart__t">Records received per day</span>
        <ul className="ih-legend" aria-label="Legend">
          <li>
            <span className="ih-swatch ih-fill-acc" aria-hidden="true" />
            Accepted
          </li>
          <li>
            <span className="ih-swatch ih-fill-rej" aria-hidden="true" />
            Rejected
          </li>
        </ul>
      </figcaption>
      <div
        ref={hover.ref}
        className="ih-plot ct-box"
        role="group"
        aria-label={`Records received per day, last ${n} days (UTC). ${daysSummary(days, dayTitle)} Use the arrow keys to read each day.`}
        {...hover.bind}
      >
        <span className="ih-axis-top" aria-hidden="true">
          {formatCount(top)}
        </span>
        <svg viewBox={`0 0 ${CHART_W} ${CHART_H}`} preserveAspectRatio="none" aria-hidden="true" focusable="false">
          <line className="ih-base" x1={0} x2={CHART_W} y1={CHART_H} y2={CHART_H} />
          {i !== null ? <rect className="ct-bar-hover" x={(i * CHART_W) / n} y={0} width={CHART_W / n} height={CHART_H} /> : null}
          {bars.map((b) => (
            <g key={b.date}>
              <rect className="ih-fill-acc" x={b.x} y={b.accepted.y} width={b.w} height={b.accepted.h} />
              <rect className="ih-fill-rej" x={b.x} y={b.rejected.y} width={b.w} height={b.rejected.h} />
            </g>
          ))}
        </svg>
        {i !== null && hover.width > 0 ? <ChartTooltip x={pointX(i, hover.width, n, "slot")} boxWidth={hover.width} title={title} rows={rows} /> : null}
      </div>
      <div className="ih-axis-x" aria-hidden="true" style={{ gridTemplateColumns: `repeat(${n}, minmax(0, 1fr))` }}>
        {days.map((d) => (
          <span key={d.date}>{dayTitle(d.date).replace(/, \d{4}$/, "")}</span>
        ))}
      </div>
      <ChartAnnounce text={i !== null ? tooltipText(title, rows) : ""} />
    </figure>
  );
}

/** The ingest edge's counters for one app: totals over the days, the chart, then one row per day, newest first. */
function EdgeCard({ project, apps, app, stats }: { project: string; apps: NamedApp[]; app: NamedApp; stats: AppIngestStats | "off" | null }) {
  const oldestFirst = stats && stats !== "off" ? (stats.daily ?? []) : [];
  const days = [...oldestFirst].reverse();
  const drops = stats && stats !== "off" ? sdkDropRows(stats) : [];
  const dropped = drops.reduce((n, r) => n + r.count, 0);
  return (
    <SettingsCard
      id="ih-edge"
      title="At the ingest edge"
      description={
        <>
          Records <b>{app.name}</b> sent in the last {INGEST_DAYS} days (UTC), and what the edge did with them.
        </>
      }
      actions={apps.length > 1 ? <AppPicker project={project} apps={apps} current={app} /> : undefined}
    >
      {stats === null ? (
        <div className="st-card__body">
          <p className="pk-load-err" role="alert">
            Couldn’t load the ingest counters of {app.name}. Reload the page to try again.
          </p>
        </div>
      ) : stats === "off" ? (
        <SettingsEmpty title="No ingest counters">This apiLens install keeps no ingest counters: they need the Valkey store, which isn’t configured.</SettingsEmpty>
      ) : (
        <>
          <div className="st-card__body">
            <Tiles counts={stats.totals} sdkDropped={dropped} />
            <DaysChart days={oldestFirst} />
          </div>
          {drops.length ? <SdkDropTable rows={drops} /> : null}
          <SettingsTable
            label="Ingest counters per day"
            head={
              <tr>
                <th scope="col">Day (UTC)</th>
                {EDGE_COUNTERS.map((c) => (
                  <th key={c.key} scope="col" className="num">
                    {c.label}
                  </th>
                ))}
                {dropped > 0 ? (
                  <th scope="col" className="num">
                    Dropped by the SDK
                  </th>
                ) : null}
              </tr>
            }
          >
            {days.map((d) => (
              <tr key={d.date}>
                <th scope="row">
                  <time dateTime={d.date}>{formatDay(`${d.date}T00:00:00Z`, "UTC")}</time>
                </th>
                {EDGE_COUNTERS.map((c) => (
                  <td key={c.key} className={d[c.key] > 0 && c.key === "rejected" ? "num warn" : "num"}>
                    {formatCount(d[c.key])}
                  </td>
                ))}
                {dropped > 0 ? <td className={(d.sdk_dropped ?? 0) > 0 ? "num warn" : "num"}>{formatCount(d.sdk_dropped ?? 0)}</td> : null}
              </tr>
            ))}
          </SettingsTable>
        </>
      )}
    </SettingsCard>
  );
}

/** The SDKs' own delivery counters for one app: failed batches, dropped records by reason, the queue. */
function SdkCard({ app, status }: { app: NamedApp; status: AppHealthStatus | null }) {
  const stats = status?.sdk_stats ?? null;
  const summary = stats ? dropSummary(stats) : null;
  const reasons = stats ? dropReasons(stats) : [];
  const shortened = stats ? shortenedRecords(stats) : 0;
  return (
    <SettingsCard
      id="ih-sdk"
      title="In the SDKs"
      description={
        <>
          What <b>{app.name}</b>’s SDKs could not deliver, before anything reached the edge.{" "}
          <a className="cp-link" href={INGEST_RUNBOOK} target="_blank" rel="noreferrer">
            What to do when a counter moves
          </a>
        </>
      }
    >
      {stats === null ? (
        <div className="st-card__body">
          <p className="pk-load-err" role="alert">
            Couldn’t load the SDK counters of {app.name}. Reload the page to try again.
          </p>
        </div>
      ) : (
        <>
          <div className="st-card__body">
            {summary ? <p className="ih-drops">{summary}</p> : null}
            <p className="ih-note">{sdkLine(stats)}</p>
          </div>
          {stats.instances > 0 ? (
            <>
              <SettingRow label="Sent">
                <span className="ih-v">{plural(stats.sent_records, "record", "records")}</span>
              </SettingRow>
              <SettingRow label="Waiting in queues">
                <span className="ih-v">{plural(stats.queued_records, "record", "records")}</span>
              </SettingRow>
              <SettingRow label="Failed batches">
                <span className="ih-v">{formatCount(stats.failed_batches)}</span>
              </SettingRow>
              <SettingRow label="Dropped">
                <span className="ih-v">{plural(stats.dropped_records, "record", "records")}</span>
              </SettingRow>
            </>
          ) : null}
          {reasons.length ? (
            <SettingsTable
              label="Dropped records by reason"
              head={
                <tr>
                  <th scope="col">Reason</th>
                  <th scope="col" className="num">
                    Records
                  </th>
                </tr>
              }
            >
              {reasons.map((r) => (
                <tr key={r.reason}>
                  <th scope="row">
                    {r.label}
                    {r.label !== r.reason ? <code className="ih-code">{r.reason}</code> : null}
                  </th>
                  <td className="num">{formatCount(r.count)}</td>
                </tr>
              ))}
            </SettingsTable>
          ) : null}
          {shortened > 0 ? (
            <div className="st-card__body ih-after">
              <p className="ih-note">{plural(shortened, "record was", "records were")} shortened to fit a batch and still sent.</p>
            </div>
          ) : null}
        </>
      )}
    </SettingsCard>
  );
}
