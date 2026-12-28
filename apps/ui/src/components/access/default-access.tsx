"use client";

// The project's default access on Access › Members (#808, #753 D2): what organization members get
// here without being added, as one row ("Everyone in <org>") with a select (Figma 07 Members). A
// narrower choice first asks the API for a dry run and confirms in the shared dialog with how many
// people lose access (the dry run's count) and who drops to a lower role, naming up to five. A
// wider choice is saved directly. Changing it needs `access.manage` and a recent sign-in (D12);
// everyone else sees the select disabled with the reason.
import { useRouter } from "next/navigation";
import { useId, useState } from "react";
import { previewDefaultAccess, setDefaultAccess } from "@/app/project/[project]/access/default-access-actions";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { useReauth } from "@/components/reauth-dialog";
import { type AccessImpact, CHOICE_HELP, DEFAULT_ACCESS_CHOICES, SAVED_TEXT, accessImpact, dropLine, isNarrower, loseLine, namesLine } from "@/lib/default-access";
import type { AccessMember, DefaultAccess } from "@/lib/identity";
import { REAUTH_CANCELLED } from "@/lib/reauth";
import { useCan } from "@/lib/permissions";
import { SettingRow, SettingsCard, StatusLine } from "../settings/settings";

type Confirm = { to: DefaultAccess; lose: number; impact: AccessImpact };
type Status = { tone: "ok" | "err" | ""; text: string };

/** The select's words for each choice. */
const CHOICE_LABEL: Record<DefaultAccess, string> = { org_role: "Org role", viewer: "Viewer", none: "No access" };

export function DefaultAccessCard({
  project,
  projectName,
  orgName,
  defaultAccess,
  members,
}: {
  project: string;
  projectName: string;
  orgName: string;
  defaultAccess: DefaultAccess;
  members: AccessMember[];
}) {
  const router = useRouter();
  const can = useCan("access.manage");
  const id = useId();
  const [current, setCurrent] = useState(defaultAccess);
  const [selected, setSelected] = useState(defaultAccess);
  const [pending, setPending] = useState(false);
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const [confirmError, setConfirmError] = useState<string | null>(null);
  const [status, setStatus] = useState<Status>({ tone: "", text: "" });
  const { withReauth, dialog: reauthDialog } = useReauth();
  const selectId = `${id}-def`;

  const apply = async (to: DefaultAccess) => {
    const result = await withReauth(() => setDefaultAccess(project, to));
    if (result.ok) {
      setCurrent(to);
      setSelected(to);
      setConfirm(null);
      setStatus({ tone: "ok", text: SAVED_TEXT[to] });
      router.refresh();
      return;
    }
    if (!confirm) setSelected(current);
    if (confirm) setConfirmError(result.error);
    else setStatus({ tone: result.code === REAUTH_CANCELLED ? "" : "err", text: result.error });
  };

  const choose = async (to: DefaultAccess) => {
    if (pending || !can.allowed || to === current) return;
    setSelected(to);
    setPending(true);
    setStatus({ tone: "", text: "" });
    try {
      if (!isNarrower(current, to)) {
        await apply(to);
        return;
      }
      const dry = await withReauth(() => previewDefaultAccess(project, to));
      if (!dry.ok) {
        setSelected(current);
        setStatus({ tone: dry.code === REAUTH_CANCELLED ? "" : "err", text: dry.error });
        return;
      }
      setConfirmError(null);
      setConfirm({ to, lose: dry.change.lose_access, impact: accessImpact(members, to) });
    } finally {
      setPending(false);
    }
  };

  const confirmChange = async () => {
    if (!confirm || pending) return;
    setPending(true);
    setConfirmError(null);
    try {
      await apply(confirm.to);
    } finally {
      setPending(false);
    }
  };

  const cancel = () => {
    setConfirm(null);
    setConfirmError(null);
    setSelected(current);
    setStatus({ tone: "", text: "Cancelled. The default access is unchanged." });
  };

  return (
    <SettingsCard>
      <SettingRow
        label={`Everyone in ${orgName}`}
        htmlFor={selectId}
        description={
          <>
            Default access for org members who are not listed below.
            {can.allowed ? <StatusLine status={status} /> : <span className="st-status">Only project admins can change the default access.</span>}
          </>
        }
      >
        <span className="st-input st-input--select">
          <select
            id={selectId}
            value={selected}
            disabled={pending || !can.allowed}
            title={CHOICE_HELP[selected]}
            onChange={(e) => void choose(e.target.value as DefaultAccess)}
          >
            {DEFAULT_ACCESS_CHOICES.map((def) => (
              <option key={def} value={def}>
                {CHOICE_LABEL[def]}
              </option>
            ))}
          </select>
        </span>
      </SettingRow>

      <ConfirmDialog
        open={confirm !== null}
        title={confirm?.to === "none" ? `Restrict ${projectName}?` : `Change the default access of ${projectName}?`}
        actionLabel={confirm?.to === "none" ? "Restrict project" : "Change default access"}
        pending={pending}
        error={confirmError}
        onConfirm={confirmChange}
        onCancel={cancel}
      >
        {confirm ? <ImpactText confirm={confirm} projectName={projectName} /> : null}
      </ConfirmDialog>
      {reauthDialog}
    </SettingsCard>
  );
}

/** What the change does, in the dialog: who loses access (the dry run's count) and who drops a role. */
function ImpactText({ confirm, projectName }: { confirm: Confirm; projectName: string }) {
  const { lose, impact } = confirm;
  const dropped = impact.drop;
  const losing = namesLine(impact.lose.map((a) => a.member), lose);
  return (
    <>
      {lose > 0 ? (
        <p data-impact="lose">
          {losing ? (
            <>
              <b>{loseLine(lose, projectName)}:</b> {losing}.
            </>
          ) : (
            <b>{loseLine(lose, projectName)}.</b>
          )}
        </p>
      ) : null}
      {dropped.length > 0 ? (
        <p data-impact="drop">
          <b>{dropLine(dropped)}:</b> {namesLine(dropped.map((a) => a.member))}.
        </p>
      ) : null}
      {lose === 0 && dropped.length === 0 ? <p>Nobody loses access or drops to a lower role.</p> : null}
      <p>Organization owners and admins, and people added to {projectName}, keep their access.</p>
    </>
  );
}
