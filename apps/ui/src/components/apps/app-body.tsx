"use client";

import Link from "next/link";
import { useId, useState } from "react";
import type { AppPageBody, EnvironmentCard, InstanceCard, Issue, Meter } from "@/lib/app-page";
import { CloseButton, Dialog } from "../dialog";
import { Icon } from "../icons";

/**
 * An app's page under its header (Figma 5.15 "App page · redesign", P1–P7): Needs attention, worst
 * first, each with one action; then Environments, each with the containers running there (CPU and
 * memory against their limit when there is one, OOM kills in red), the ones that stopped today
 * folded under them, and a footnote when numbers are missing; an About rail on the right. A row, or
 * an issue's See instance, opens the instance's side panel. `body.environments` is empty with
 * `statusFailed` when the app's status could not be read.
 */
export function AppBody({ body, statusFailed = false }: { body: AppPageBody; statusFailed?: boolean }) {
  const all = body.environments.flatMap((e) => [...e.rows, ...(e.stopped?.rows ?? [])]);
  const [open, setOpen] = useState<InstanceCard | null>(null);
  const openId = (id: string) => setOpen(all.find((r) => r.id === id) ?? null);
  return (
    <div className="apx-cols">
      <div className="apx-main">
        {body.issues.length ? (
          <Group title="Needs attention" count={body.issues.length}>
            <ul className="apx-card apx-issues">
              {body.issues.map((i) => (
                <IssueItem key={`${i.problem}`} issue={i} onOpen={openId} />
              ))}
            </ul>
          </Group>
        ) : null}
        <Group title="Environments" count={body.environments.length}>
          {statusFailed ? (
            <p className="apx-note" role="alert">
              What runs where couldn’t be loaded. Reload the page to try again.
            </p>
          ) : body.environments.length === 0 ? (
            <p className="apx-note">No instance has reported yet. Instances show up here once the SDK sends its first heartbeat.</p>
          ) : (
            body.environments.map((e) => <Environment key={e.environment} env={e} onOpen={setOpen} />)
          )}
        </Group>
      </div>
      <aside className="apx-about" aria-label="About">
        <h2 className="apx-about__title">About</h2>
        <dl>
          {body.about.map(([k, v]) => (
            <div key={k} className="apx-fact">
              <dt>{k}</dt>
              <dd>{v}</dd>
            </div>
          ))}
        </dl>
      </aside>
      {open ? <InstancePanel row={open} onClose={() => setOpen(null)} /> : null}
    </div>
  );
}

function Group({ title, count, children }: { title: string; count: number; children: React.ReactNode }) {
  return (
    <section className="apx-group" aria-label={title}>
      <h2 className="apx-group__title">
        {title}
        <span className="apx-group__count">{count}</span>
      </h2>
      {children}
    </section>
  );
}

function IssueItem({ issue: i, onOpen }: { issue: Issue; onOpen: (id: string) => void }) {
  const a = i.action;
  return (
    <li className={`apx-issue is-${i.tone}`}>
      <div className="apx-issue__text">
        <p className="apx-issue__problem">{i.problem}</p>
        <p className="apx-issue__detail">{i.detail}</p>
      </div>
      {"instance" in a ? (
        <button type="button" className="ah-btn ah-btn--secondary ah-btn--sm" onClick={() => onOpen(a.instance)}>
          {a.label}
        </button>
      ) : a.external ? (
        <a className="ah-btn ah-btn--secondary ah-btn--sm" href={a.href} target="_blank" rel="noreferrer">
          {a.label}
        </a>
      ) : (
        <Link className="ah-btn ah-btn--secondary ah-btn--sm" href={a.href}>
          {a.label}
        </Link>
      )}
    </li>
  );
}

function Environment({ env, onOpen }: { env: EnvironmentCard; onOpen: (r: InstanceCard) => void }) {
  const [showStopped, setShowStopped] = useState(false);
  const stoppedId = useId();
  return (
    <div className="apx-card apx-env" role="group" aria-label={env.environment}>
      <div className="apx-env__head">
        <span className="apx-env__name">{env.environment}</span>
        {env.version ? <span className="apx-mono">{env.version}</span> : null}
        {env.commit ? <span className="apx-mono apx-dim">{env.commit}</span> : null}
        {env.note ? <span className={`apx-env__note is-${env.noteTone}`}>{env.note}</span> : null}
        {env.count ? <span className="apx-env__count">{env.count}</span> : null}
      </div>
      {env.rows.map((r) => (
        <InstanceRow key={r.id} row={r} onOpen={onOpen} />
      ))}
      {env.stopped ? (
        <>
          <button type="button" className={`apx-stopped is-${env.stopped.tone}`} aria-expanded={showStopped} aria-controls={stoppedId} onClick={() => setShowStopped((s) => !s)}>
            <Icon name={showStopped ? "chevronDown" : "chevronRight"} />
            {env.stopped.text}
          </button>
          <div id={stoppedId} hidden={!showStopped}>
            {env.stopped.rows.map((r) => (
              <InstanceRow key={r.id} row={r} onOpen={onOpen} />
            ))}
          </div>
        </>
      ) : null}
      {env.footnote ? (
        <p className="apx-foot">
          {env.footnote.text}
          {env.footnote.link ? (
            <>
              {" "}
              <Link className="cp-link" href={env.footnote.link.href}>
                {env.footnote.link.label}
              </Link>
              .
            </>
          ) : null}
        </p>
      ) : null}
    </div>
  );
}

function InstanceRow({ row: r, onOpen }: { row: InstanceCard; onOpen: (r: InstanceCard) => void }) {
  return (
    <button type="button" className={`apx-inst is-${r.tone}`} onClick={() => onOpen(r)}>
      <span className="apx-inst__id">
        <span className="apx-inst__line">
          <span className="apx-inst__name">{r.name}</span>
          {r.flag ? <span className="apx-inst__flag">{r.flag}</span> : null}
        </span>
        <span className="apx-inst__sub">{r.sub}</span>
      </span>
      {r.cpu ? <Gauge label="CPU" m={r.cpu} className="apx-gauge--cpu" /> : null}
      {r.memory ? <Gauge label="Memory" m={r.memory} className="apx-gauge--mem" /> : null}
    </button>
  );
}

function Gauge({ label, m, className }: { label: string; m: Meter; className: string }) {
  return (
    <span className={`apx-gauge ${className} is-${m.tone}`}>
      <span className="apx-gauge__top">
        <span className="apx-gauge__label">{label}</span>
        <span className="apx-gauge__value">{m.value}</span>
      </span>
      {m.level != null ? (
        <span className="apx-meter" aria-hidden="true">
          <span style={{ width: `${m.level * 10}%` }} />
        </span>
      ) : null}
    </span>
  );
}

function InstancePanel({ row, onClose }: { row: InstanceCard; onClose: () => void }) {
  const titleId = useId();
  return (
    <Dialog drawer onClose={onClose} labelledBy={titleId}>
      <div className="ah-drawer__in">
        <header className="ah-drawer__head">
          <div>
            <h2 id={titleId} className="ah-drawer__title">
              {row.name}
            </h2>
            <p className="ah-drawer__sub">{row.sub}</p>
          </div>
          <CloseButton onClick={onClose} label="Close instance" />
        </header>
        <div className="ah-drawer__body ap-panel">
          {row.details.map((g) => (
            <section key={g.title} className="ap-panel__group" aria-label={g.title}>
              <h3 className="ap-panel__title">{g.title}</h3>
              <dl className="ap-panel__rows">
                {g.rows.map(([k, v]) => (
                  <div key={k} className="ap-panel__row">
                    <dt>{k}</dt>
                    <dd className={(k === "Memory" && row.memory?.tone === "danger") || (k === "Restarts" && row.flag.includes("OOM")) ? "ap-bad" : k === "CPU" && row.cpu?.tone === "warning" ? "ap-warn" : undefined}>{v}</dd>
                  </div>
                ))}
              </dl>
            </section>
          ))}
        </div>
      </div>
    </Dialog>
  );
}
