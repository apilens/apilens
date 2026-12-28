"use client";

import { useRouter } from "next/navigation";
import type { ReactNode } from "react";
import { ChartAnnounce, ChartTooltip, type TooltipRow } from "@/components/charts/chart-tooltip";
import { useChartHover } from "@/components/charts/use-chart-hover";
import { pointX, tooltipText } from "@/lib/chart-hover";
import { formatBytes } from "@/lib/explore";
import { compactCount } from "@/lib/explore-query";
import type { ProjectUsage, QuotaUsage, UsageDay } from "@/lib/identity";
import { formatCount, share } from "@/lib/ingest-health";
import { formatDay } from "@/lib/passkey-settings";
import { USAGE_WINDOWS, type UsageWindow, quotaMeter, recordsLimitLine, rejectReasons, usageBars, usageHref, usageSummary } from "@/lib/project-usage";
import { projectHref } from "@/lib/routes";
import { Segmented, SettingRow, SettingsCard, SettingsEmpty, SettingsPage, SettingsTable, StatTile, StatTiles } from "../settings/settings";
import "../security/security.css";
import "./ingest-health.css";
import "./usage.css";

/** What the page loaded: `off` when the install keeps no ingest counters (503), null when the API could not answer. */
export type UsageLoad = ProjectUsage | "off" | null;

const WINDOW_OPTIONS = USAGE_WINDOWS.map((d) => ({ value: String(d) as `${UsageWindow}`, label: `${d} days` }));

/**
 * `/project/<project>/settings/usage` (#819, Figma 5.13 screen 06): the records the project sent over
 * the last 7 or 30 UTC days (`?days=`), per day, what the edge rejected and why, and the ingest
 * quota. `apps` (the per-app table and one app's health) follows the chart; `retention` comes
 * last. Read-only for everyone who can view the project.
 */
export function UsageSection({
  project,
  app,
  days,
  usage,
  apps,
  retention,
}: {
  project: string;
  app?: string;
  days: UsageWindow;
  usage: UsageLoad;
  apps: ReactNode;
  retention: ReactNode;
}) {
  const router = useRouter();
  const base = projectHref(project, "settings", "usage");
  return (
    <SettingsPage
      title="Usage"
      lead="What this project sent, what was lost on the way and how long it is kept."
      actions={
        <Segmented
          label="Period"
          value={String(days) as `${UsageWindow}`}
          options={WINDOW_OPTIONS}
          onChange={(v) => router.push(usageHref(base, Number(v) as UsageWindow, app), { scroll: false })}
        />
      }
    >
      {usage === null ? (
        <p className="pk-load-err" role="alert">
          Couldn’t load this project’s usage. Reload the page to try again.
        </p>
      ) : usage === "off" ? (
        <SettingsCard>
          <SettingsEmpty title="No usage counters">This apiLens install keeps no ingest counters: they need the Valkey store, which isn’t configured.</SettingsEmpty>
        </SettingsCard>
      ) : (
        <Totals usage={usage} />
      )}
      {apps}
      {usage && usage !== "off" ? <Details usage={usage} /> : null}
      {retention}
    </SettingsPage>
  );
}

/** The three tiles and the records-per-day chart. */
function Totals({ usage }: { usage: ProjectUsage }) {
  const { accepted, rejected } = usage.totals;
  const received = accepted + rejected;
  const days = usage.daily ?? [];
  const meter = quotaMeter(usage.quota);
  const avg = usage.days > 0 ? Math.round(accepted / usage.days) : 0;
  const rejectedShare = share(rejected, received);
  return (
    <>
      <StatTiles>
        <StatTile label="Accepted" value={<span title={formatCount(accepted)}>{compactCount(accepted)}</span>} sub={`${formatCount(avg)} a day on average`} />
        <StatTile
          label="Rejected"
          value={<span title={formatCount(rejected)}>{compactCount(rejected)}</span>}
          sub={rejectedShare ? `${rejectedShare} of received` : "Nothing received"}
          tone={rejected > 0 ? "warn" : undefined}
        />
        <StatTile
          label="Received"
          value={formatBytes(usage.bytes)}
          sub={meter ? `Today ${formatBytes(usage.quota.bytes_today)} of ${formatBytes(usage.quota.bytes_per_day)}` : `In the last ${usage.days} days`}
          tone={meter?.tone === "over" ? "err" : meter?.tone === "warn" ? "warn" : undefined}
        />
      </StatTiles>
      <SettingsCard title="Records per day">
        {received === 0 ? (
          <SettingsEmpty title="Nothing received yet">
            Nothing reached the ingest edge in the last {usage.days} days. Records appear here once an SDK sends data to this project.
          </SettingsEmpty>
        ) : (
          <div className="st-card__body">
            <DaysChart days={days} />
          </div>
        )}
      </SettingsCard>
    </>
  );
}

/** What the edge rejected by reason, the records by environment and the quota. */
function Details({ usage }: { usage: ProjectUsage }) {
  const reasons = rejectReasons(usage.totals.rejected_by_reason);
  const envs = usage.environments ?? [];
  return (
    <>
      {reasons.length > 0 ? (
        <SettingsCard title="Rejected records" description={`What the ingest edge refused in the last ${usage.days} days, by reason.`}>
          <SettingsTable
            label="Rejected records by reason"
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
                  {r.label !== r.reason ? <code className="us-code">{r.reason}</code> : null}
                </th>
                <td className="num">{formatCount(r.records)}</td>
              </tr>
            ))}
          </SettingsTable>
        </SettingsCard>
      ) : null}
      {envs.length > 0 ? (
        <SettingsCard title="Per environment">
          <SettingsTable
            label="Accepted records by environment"
            head={
              <tr>
                <th scope="col">Environment</th>
                <th scope="col" className="num">
                  Accepted
                </th>
              </tr>
            }
          >
            {envs.map((e) => (
              <tr key={e.environment}>
                <th scope="row" className="mono">
                  {e.environment}
                </th>
                <td className="num">{formatCount(e.accepted)}</td>
              </tr>
            ))}
          </SettingsTable>
        </SettingsCard>
      ) : null}
      <QuotaCard quota={usage.quota} />
    </>
  );
}

const CHART_W = 700;
const CHART_H = 96;
// Days are calendar dates the API buckets in UTC, so they read in UTC whatever the user's zone.
const dayTitle = (date: string) => formatDay(`${date}T00:00:00Z`, "UTC");

/**
 * Accepted records per day, oldest left, today's bar in the accent. Hovering, tapping or arrowing
 * through a day shows its accepted, rejected and bytes (shared chart hover); the group's label
 * summarises the period.
 */
function DaysChart({ days }: { days: UsageDay[] }) {
  const n = days.length;
  const hover = useChartHover<HTMLDivElement>(n, "slot");
  const i = hover.index;
  const { bars } = usageBars(days, CHART_W, CHART_H);
  const title = i !== null ? dayTitle(days[i].date) : "";
  const rows: TooltipRow[] =
    i !== null
      ? [
          { label: "Accepted", value: formatCount(days[i].accepted), swatch: "us-bar--last" },
          { label: "Rejected", value: formatCount(days[i].rejected) },
          { label: "Bytes", value: formatBytes(days[i].bytes) },
        ]
      : [];
  if (n === 0) return null;
  const first = dayTitle(days[0].date).replace(/, \d{4}$/, "");
  const last = dayTitle(days[n - 1].date).replace(/, \d{4}$/, "");
  return (
    <figure className="us-chart">
      <div
        ref={hover.ref}
        className="ih-plot us-plot ct-box"
        role="group"
        aria-label={`Records accepted per day, last ${n} days (UTC). ${usageSummary(days, dayTitle)} Use the arrow keys to read each day.`}
        {...hover.bind}
      >
        <svg viewBox={`0 0 ${CHART_W} ${CHART_H}`} preserveAspectRatio="none" aria-hidden="true" focusable="false">
          {i !== null ? <rect className="ct-bar-hover" x={(i * CHART_W) / n} y={0} width={CHART_W / n} height={CHART_H} /> : null}
          {bars.map((b, j) => (
            <rect key={b.date} className={j === n - 1 ? "us-bar us-bar--last" : "us-bar"} x={b.x} y={b.y} width={b.w} height={b.h} rx={2} />
          ))}
        </svg>
        {i !== null && hover.width > 0 ? <ChartTooltip x={pointX(i, hover.width, n, "slot")} boxWidth={hover.width} title={title} rows={rows} /> : null}
      </div>
      <div className="us-axis-x" aria-hidden="true">
        <span>{first}</span>
        <span>{last}</span>
      </div>
      <ChartAnnounce text={i !== null ? tooltipText(title, rows) : ""} />
    </figure>
  );
}

/** The configured ingest limits, one row each; a meter of today's bytes when a bytes-per-day quota is set. */
function QuotaCard({ quota }: { quota: QuotaUsage }) {
  const meter = quotaMeter(quota);
  return (
    <SettingsCard title="Quota" description="The ingest limits of this install. Records over a limit are rejected at the edge.">
      <SettingRow label="Records per minute">
        <span className="us-v">{recordsLimitLine(quota)}</span>
      </SettingRow>
      <SettingRow label={<span id="us-meter-l">Bytes per day</span>} description={meter ? meter.label : undefined}>
        {meter ? (
          <div
            className={`us-meter__track us-meter--${meter.tone}`}
            role="meter"
            aria-labelledby="us-meter-l"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={meter.percent}
            aria-valuetext={meter.label}
          >
            <span className="us-meter__fill" style={{ width: `${meter.percent}%` }} />
          </div>
        ) : (
          <span className="us-v">Unlimited</span>
        )}
      </SettingRow>
      <SettingRow label="Rejected today by a quota">
        <span className={quota.rejected_today > 0 ? "us-v us-v--hot" : "us-v"}>{formatCount(quota.rejected_today)}</span>
      </SettingRow>
    </SettingsCard>
  );
}
