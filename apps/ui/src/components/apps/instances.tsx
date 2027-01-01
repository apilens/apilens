"use client";

import { useId, useState } from "react";
import type { InstanceRow } from "@/lib/app-page";
import { CloseButton, Dialog } from "../dialog";
import { Icon } from "../icons";

/**
 * An app page's Instances (Figma 5.15 D1–D3): its live processes, worst first, each with where it
 * runs (pod or host), environment, version and SDK, since when it runs, restarts and OOM kills
 * over 24 hours, CPU and memory now, and its last heartbeat. Colour only when wrong: CPU or memory
 * at 90%+ of the limit amber, an OOM kill or memory at its limit red. Instances that stopped in the
 * last 24 hours fold under the live ones. A row opens its side panel: now, where it runs, the
 * process and the day's restarts, fields the SDK did not report left out. `rows` is null when the
 * app's status could not be read.
 */
export function Instances({ rows }: { rows: { live: InstanceRow[]; ended: InstanceRow[] } | null }) {
  const [open, setOpen] = useState<InstanceRow | null>(null);
  const [showEnded, setShowEnded] = useState(false);
  const endedId = useId();
  return (
    <section className="ap-sec" aria-labelledby="ap-instances">
      <div className="ap-sec__head">
        <h2 id="ap-instances" className="ap-sec__title">
          Instances
        </h2>
        {rows ? <span className="ap-sec__hint">{rows.live.length ? `${rows.live.length} running · click one for where it runs and its restarts` : "None running now"}</span> : null}
      </div>
      {rows === null ? (
        <p className="ap-sec__note" role="alert">
          Instances could not be loaded.
        </p>
      ) : rows.live.length + rows.ended.length === 0 ? (
        <p className="ap-sec__note">No instance has reported in the last 24 hours.</p>
      ) : (
        <>
          {rows.live.length ? <InstanceTable rows={rows.live} onOpen={setOpen} label="Running instances" /> : null}
          {rows.ended.length ? (
            <>
              <button type="button" className="ap-ended" aria-expanded={showEnded} aria-controls={endedId} onClick={() => setShowEnded((s) => !s)}>
                <Icon name={showEnded ? "chevronDown" : "chevronRight"} />
                {rows.ended.length} stopped in the last 24 hours
              </button>
              <div id={endedId} hidden={!showEnded}>
                <InstanceTable rows={rows.ended} onOpen={setOpen} label="Stopped instances" ended />
              </div>
            </>
          ) : null}
        </>
      )}
      {open ? <InstancePanel row={open} onClose={() => setOpen(null)} /> : null}
    </section>
  );
}

function InstanceTable({ rows, onOpen, label, ended = false }: { rows: InstanceRow[]; onOpen: (r: InstanceRow) => void; label: string; ended?: boolean }) {
  return (
    <table className={`tr-table ap-inst${ended ? " ap-inst--ended" : ""}`} aria-label={label}>
      <thead>
        <tr>
          <th scope="col">Instance</th>
          <th scope="col" className="ap-r">
            Started
          </th>
          <th scope="col" className="ap-r">
            Restarts · 24 h
          </th>
          <th scope="col" className="ap-r">
            CPU
          </th>
          <th scope="col" className="ap-r">
            Memory
          </th>
          <th scope="col" className="ap-r">
            Last seen
          </th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <tr key={r.id} className={`ap-inst__row is-${r.tone}`}>
            <td>
              <button type="button" className="ap-inst__open" onClick={() => onOpen(r)}>
                <span className="ap-inst__name">{r.name}</span>
                <span className="ap-inst__sub">{r.sub}</span>
              </button>
            </td>
            <td className="ap-r ap-inst__dim">{r.started}</td>
            <td className={`ap-r ${r.restartsBad ? "ap-bad" : "ap-inst__dim"}`}>{r.restarts}</td>
            <td className={`ap-r ap-mono${r.cpuHot ? " ap-warn" : ""}`}>{r.cpu}</td>
            <td className={`ap-r ap-mono${r.memTone === "danger" ? " ap-bad" : r.memTone === "warning" ? " ap-warn" : ""}`}>{r.memory}</td>
            <td className="ap-r ap-inst__dim">{r.lastSeen}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function InstancePanel({ row, onClose }: { row: InstanceRow; onClose: () => void }) {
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
                    <dd className={(k === "Memory" && row.memTone === "danger") || (k === "Restarts" && row.restartsBad) ? "ap-bad" : k === "CPU" && row.cpuHot ? "ap-warn" : undefined}>{v}</dd>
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
