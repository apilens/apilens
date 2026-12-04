"use client";

import { useRouter } from "next/navigation";
import Link from "next/link";
import { useEffect, useRef, useState, useTransition } from "react";
import { createOrganization } from "@/app/organizations/new/actions";
import { type CreateOrgResult, type SlugStatus, checkableSlug, createOrgError, createSlugChecker, offeredSuggestions, slugify } from "@/lib/org-slug";
import { orgHref } from "@/lib/routes";
import { ObIcon } from "../onboarding/ob";
import { PageHeader } from "../page-header";
import "../org-settings/org-settings.css";
import "./org.css";

const FAILED: CreateOrgResult = { ok: false, code: "unknown_error", error: createOrgError("unknown_error") };

/**
 * `/organizations/new`: create an organization after onboarding. The address is checked as the
 * user types (debounced, the previous check aborted) and Create calls `POST /orgs`, then opens the
 * new organization, which offers its first project.
 */
export function NewOrg({ host = "" }: { host?: string }) {
  const router = useRouter();
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [edited, setEdited] = useState(false);
  const [checked, setChecked] = useState<{ slug: string; status: SlugStatus } | null>(null);
  // The last taken answer's suggestions, kept so the user can switch between them after picking one.
  const [offered, setOffered] = useState<string[]>([]);
  const noteChecked = (slug: string, status: SlugStatus) => {
    setChecked({ slug, status });
    if (status.kind === "taken" && status.suggestions.length > 0) setOffered(status.suggestions);
  };
  const [problem, setProblem] = useState<string | null>(null);
  const [creating, startCreating] = useTransition();
  const address = edited ? slug : slugify(name);

  const checker = useRef<ReturnType<typeof createSlugChecker> | null>(null);
  useEffect(() => {
    const c = createSlugChecker({ onResult: noteChecked });
    checker.current = c;
    return () => c.cancel();
  }, []);
  useEffect(() => {
    checker.current?.check(address);
  }, [address]);

  const status: SlugStatus =
    checked?.slug === address ? checked.status : checkableSlug(address) ? { kind: "checking" } : { kind: "idle" };
  const taken = status.kind === "taken";
  const offers = offeredSuggestions(offered, address, status);
  const ok = name.trim().length > 1 && checkableSlug(address) && (status.kind === "available" || status.kind === "unknown");

  const create = () =>
    startCreating(async () => {
      const target = address;
      setProblem(null);
      const res = await createOrganization(name, target).catch(() => FAILED);
      if (res.ok) {
        router.push(orgHref(res.slug));
        return;
      }
      if ("suggestions" in res) {
        noteChecked(target, { kind: "taken", suggestions: res.suggestions, raced: true });
        return;
      }
      setProblem(res.error);
    });

  return (
    <div className="page os org-page org-page--form">
      <PageHeader title="Create an organization" lead="For a separate team or company. You will be its owner." />
      <form
        className="os-card"
        onSubmit={(e) => {
          e.preventDefault();
          if (ok && !creating) create();
        }}
        noValidate
      >
        <div className="os-card__body">
          <div className="ob-f">
            <label className="ob-l" htmlFor="new-org-name">
              Organization name
            </label>
            <div className="ob-in">
              <ObIcon name="building" />
              <input
                id="new-org-name"
                autoFocus
                value={name}
                onChange={(e) => {
                  setName(e.target.value);
                  // A picked suggestion belonged to the old name: the address follows the name again.
                  if (offered.includes(slug)) setEdited(false);
                }}
                placeholder="Acme"
                maxLength={100}
                aria-describedby="new-org-address"
              />
            </div>
          </div>
          <div className="ob-f">
            <label className="ob-l" htmlFor="new-org-slug">
              Address
            </label>
            <div className={`ob-in${taken ? " bad" : ""}`}>
              <ObIcon name="link" />
              <span className="pre">{host ? `${host}/org/` : "/org/"}</span>
              <input
                id="new-org-slug"
                value={address}
                onChange={(e) => {
                  setEdited(true);
                  setSlug(slugify(e.target.value));
                }}
                aria-invalid={taken}
                aria-describedby="new-org-address"
              />
              <span className="r" aria-live="polite">
                {status.kind === "available" ? (
                  <>
                    <ObIcon name="done" />
                    Available
                  </>
                ) : status.kind === "checking" ? (
                  <span className="org-muted">Checking…</span>
                ) : taken ? (
                  <span className="org-bad">Taken</span>
                ) : null}
              </span>
            </div>
            <p id="new-org-address" className="org-hint">
              Used in links and the CLI. It cannot be changed later.
            </p>
            {offers.length > 0 ? (
              <div className="org-hint cp-row">
                <span>Free:</span>
                <span className="cp-chips">
                  {offers.map((s) => (
                    <button
                      key={s}
                      type="button"
                      className={`cp-chip${s === address ? " on" : ""}`}
                      aria-pressed={s === address}
                      onClick={() => {
                        setEdited(true);
                        setSlug(s);
                      }}
                    >
                      {s}
                    </button>
                  ))}
                </span>
              </div>
            ) : null}
          </div>
          {problem ? (
            <p className="ob-err" role="alert">
              {problem}
            </p>
          ) : null}
        </div>
        <div className="os-card__foot">
          <Link className="ah-btn ah-btn--ghost ah-btn--sm" href="/organizations">
            Cancel
          </Link>
          <button
            type="submit"
            className={`ah-btn ah-btn--primary ah-btn--sm${creating ? " is-loading" : ""}`}
            disabled={!ok || creating}
            aria-busy={creating || undefined}
          >
            Create organization
          </button>
        </div>
      </form>
    </div>
  );
}
