"use client";

import { type FormEvent, type KeyboardEvent, useState, useTransition } from "react";
import { saveInboundFilters } from "@/app/project/[project]/settings/inbound-filters-actions";
import { compactCount } from "@/lib/explore-query";
import type { InboundFilters, PutInboundFiltersRequest } from "@/lib/identity";
import {
  APPLIES_WITHIN,
  LISTS,
  type ListKey,
  MAX_RULES,
  TOGGLES,
  type ToggleKey,
  addError,
  filteredTiles,
  filtersOf,
  sameFilters,
} from "@/lib/inbound-filters";
import { formatCount } from "@/lib/ingest-health";
import { useCan } from "@/lib/permissions";
import { Chip, ReadOnlyNote, SaveBar, SettingRow, SettingsCard, SettingsEmpty, SettingsPage, StatTile, StatTiles, Switch } from "../settings/settings";
import "../security/security.css";
import "./privacy.css";

type Status = { tone: "ok" | "err"; text: string } | null;

/**
 * `/project/<project>/settings/inbound-filters` (Figma 04b "Inbound filters"): request records the
 * ingest edge drops before storing or counting them. Three built-in filters as switches, the
 * project's own paths and IPs as chips with an inline "+ Add", then what was dropped over the last
 * 7 days. Holders of `project.update` (project admins and editors) edit; viewers see the same
 * filters read-only.
 */
export function InboundFiltersSettings({ project, filters }: { project: string; filters: InboundFilters | null }) {
  const manage = useCan("project.update").allowed;
  return (
    <SettingsPage title="Inbound filters" lead="Requests that match are dropped at the ingest edge: not stored, not counted.">
      {filters === null ? (
        <p className="pk-load-err" role="alert">
          Couldn’t load this project’s inbound filters. Reload the page to try again.
        </p>
      ) : (
        <FiltersEditor project={project} initial={filters} manage={manage} />
      )}
    </SettingsPage>
  );
}

function FiltersEditor({ project, initial, manage }: { project: string; initial: InboundFilters; manage: boolean }) {
  const [saved, setSaved] = useState<InboundFilters>(initial);
  const [draft, setDraft] = useState<PutInboundFiltersRequest>(() => filtersOf(initial));
  // An entry the API refused on the last save, per list.
  const [refused, setRefused] = useState<Partial<Record<ListKey, string>>>({});
  const [status, setStatus] = useState<Status>(null);
  const [pending, start] = useTransition();

  const dirty = !sameFilters(draft, filtersOf(saved));

  const change = (next: Partial<PutInboundFiltersRequest>) => {
    setDraft((d) => ({ ...d, ...next }));
    setRefused({});
    setStatus(null);
  };

  const discard = () => {
    setDraft(filtersOf(saved));
    setRefused({});
    setStatus(null);
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!manage || !dirty || pending) return;
    const sent = draft;
    start(async () => {
      const result = await saveInboundFilters(project, sent);
      if (!result.ok) {
        setStatus({ tone: "err", text: result.error });
        if (result.row) {
          // The API counts entries of the list it received, in order.
          const { key, index, reason } = result.row;
          const entry = sent[key][index];
          if (entry !== undefined) setRefused({ [key]: `“${entry}” wasn’t accepted: ${reason}.` });
        }
        return;
      }
      setSaved(result.filters);
      setDraft(filtersOf(result.filters));
      setRefused({});
      setStatus({ tone: "ok", text: `Saved. The ingest edge applies it within ${APPLIES_WITHIN}.` });
    });
  };

  return (
    <>
      {manage ? null : <ReadOnlyNote>You can see these filters. Only project admins and editors can change them.</ReadOnlyNote>}
      <form onSubmit={submit} noValidate className="prv-form">
        <SettingsCard title="Filters" description="Built-in filters for traffic you rarely want to see.">
          {TOGGLES.map((t) => (
            <SettingRow key={t.key} label={t.title} description={t.help} descriptionId={`if-${t.key}-help`}>
              <Switch
                on={draft[t.key]}
                label={t.title}
                describedBy={`if-${t.key}-help`}
                disabled={!manage || pending}
                onChange={(on) => change({ [t.key]: on } as Record<ToggleKey, boolean>)}
              />
            </SettingRow>
          ))}
        </SettingsCard>
        <SettingsCard title="Custom filters" description="Your own rules, for every app in this project.">
          {LISTS.map((list) => (
            <SettingRow key={list.key} label={list.title} description={list.help} align="top">
              <EntryChips list={list} rows={draft[list.key]} refused={refused[list.key]} manage={manage} pending={pending} onChange={(rows) => change({ [list.key]: rows })} />
            </SettingRow>
          ))}
        </SettingsCard>
        {manage ? <SaveBar dirty={dirty} pending={pending} status={status} text={status?.tone === "err" ? status.text : undefined} onDiscard={discard} /> : null}
      </form>
      <FilteredCard filtered={saved.filtered} />
    </>
  );
}

interface EntryChipsProps {
  list: (typeof LISTS)[number];
  rows: string[];
  refused?: string;
  manage: boolean;
  pending: boolean;
  onChange: (rows: string[]) => void;
}

/** One custom list as chips; "+ Add" opens an inline field (Enter adds, Esc cancels). */
function EntryChips({ list, rows, refused, manage, pending, onChange }: EntryChipsProps) {
  const [adding, setAdding] = useState(false);
  const [value, setValue] = useState("");
  const [error, setError] = useState<string | null>(null);
  const id = `if-${list.key}-add`;
  const full = rows.length >= MAX_RULES;

  const close = () => {
    setAdding(false);
    setValue("");
    setError(null);
  };

  const add = () => {
    const v = value.trim();
    if (v === "") return close();
    const err = addError(list.key, rows, v);
    if (err) {
      setError(err);
      return;
    }
    onChange([...rows, v]);
    setValue("");
    setError(null);
  };

  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") {
      // Enter adds the chip; the form is saved from the save bar.
      e.preventDefault();
      add();
    } else if (e.key === "Escape") {
      e.preventDefault();
      close();
    }
  };

  return (
    <div className="prv-field">
      <ul className="st-chips prv-chips" aria-label={list.title}>
        {rows.map((v, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: entries are unique in a list, the index keeps a stale render stable.
          <li key={`${i}:${v}`}>
            <Chip onRemove={manage && !pending ? () => onChange(rows.filter((_, j) => j !== i)) : undefined} removeLabel={`Remove ${v}`}>
              {v}
            </Chip>
          </li>
        ))}
        {manage ? (
          <li>
            {adding ? (
              <span className={`st-chip-input${error ? " bad" : ""}`}>
                <input
                  id={id}
                  // biome-ignore lint/a11y/noAutofocus: the field opens on the user's "+ Add".
                  autoFocus
                  value={value}
                  spellCheck={false}
                  autoComplete="off"
                  placeholder={list.placeholder}
                  aria-label={`New ${list.noun}`}
                  aria-invalid={error !== null}
                  aria-describedby={error ? `${id}-err` : undefined}
                  disabled={pending}
                  onChange={(e) => {
                    setValue(e.target.value);
                    setError(null);
                  }}
                  onKeyDown={onKey}
                  onBlur={() => {
                    if (value.trim() === "") close();
                  }}
                />
              </span>
            ) : (
              <button type="button" className="st-chip-add" disabled={pending || full} onClick={() => setAdding(true)} aria-label={`Add a ${list.noun}`}>
                + Add
              </button>
            )}
          </li>
        ) : rows.length === 0 ? (
          <li className="prv-note">None</li>
        ) : null}
      </ul>
      {error ? (
        <p id={`${id}-err`} className="st-field-err" role="alert">
          {error}
        </p>
      ) : null}
      {refused ? (
        <p className="st-field-err" role="alert">
          {refused}
        </p>
      ) : null}
      {manage && full ? <p className="prv-note">This list has the most entries allowed ({MAX_RULES}).</p> : null}
    </div>
  );
}

/** What the filters dropped over the last 7 days, or why there is nothing to show. */
function FilteredCard({ filtered }: { filtered: InboundFilters["filtered"] }) {
  const tiles = filteredTiles(filtered);
  return (
    <SettingsCard title={`Filtered, last ${filtered?.days ?? 7} days`}>
      {tiles ? (
        <div className="st-card__body">
          <StatTiles>
            {tiles.map((t) => (
              <StatTile key={t.label} label={t.label} value={<span title={formatCount(t.value)}>{compactCount(t.value)}</span>} />
            ))}
          </StatTiles>
        </div>
      ) : (
        <SettingsEmpty title="No filter counts">This apiLens install keeps no ingest counters: they need the Valkey store, which isn’t configured.</SettingsEmpty>
      )}
    </SettingsCard>
  );
}
