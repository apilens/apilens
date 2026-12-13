"use client";

// The pieces every Security → Two-factor dialog shares: the modal frame, the QR code, copying,
// and the backup codes shown once (copy, download, print, "I saved them").
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { encode } from "uqr";
import { BACKUP_CODES_FILE, backupCodesPrintHtml, backupCodesText } from "@/lib/two-factor-settings";
import { BusyButton, Notice } from "../onboarding/auth-primitives";

/**
 * A native modal `<dialog>`: focus moves into it and stays there, Escape and the close button
 * call `onClose` unless `locked` (the backup codes must be acknowledged first).
 */
export function Dialog({ title, children, onClose, locked = false }: { title: string; children: ReactNode; onClose: () => void; locked?: boolean }) {
  const ref = useRef<HTMLDialogElement>(null);
  const latest = useRef({ locked, onClose });
  useEffect(() => {
    latest.current = { locked, onClose };
  });

  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (!d.open) d.showModal();
    const cancel = (e: Event) => {
      e.preventDefault();
      if (!latest.current.locked) latest.current.onClose();
    };
    d.addEventListener("cancel", cancel);
    return () => {
      d.removeEventListener("cancel", cancel);
      if (d.open) d.close();
    };
  }, []);

  return (
    <dialog ref={ref} className="tf-dialog" aria-labelledby="tf-dialog-title">
      <div className="tf-dialog__head">
        <h2 id="tf-dialog-title">{title}</h2>
        {locked ? null : (
          <button type="button" className="tf-x" onClick={onClose} aria-label="Close">
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path d="M4 4l8 8M12 4l-8 8" />
            </svg>
          </button>
        )}
      </div>
      {children}
    </dialog>
  );
}

/** A dialog's single message and its one way out: the Close (or Cancel and Try again) footer. */
export function MessageBody({ notice, children }: { notice: ReactNode; children: ReactNode }) {
  return (
    <>
      <div className="tf-dialog__body">{notice}</div>
      <div className="tf-dialog__foot">{children}</div>
    </>
  );
}

export function ErrorLine({ id, text }: { id: string; text: string | null }) {
  return (
    <div aria-live="polite">
      {text ? (
        <p id={id} className="ob-err" role="alert">
          {text}
        </p>
      ) : null}
    </div>
  );
}

/** The `otpauth://` URI as a QR code, drawn as one SVG path (dark on white in both themes). */
export function QrCode({ uri }: { uri: string }) {
  const { size, d } = useMemo(() => {
    const qr = encode(uri, { ecc: "M", border: 2 });
    let path = "";
    qr.data.forEach((row, y) =>
      row.forEach((dark, x) => {
        if (dark) path += `M${x} ${y}h1v1h-1z`;
      }),
    );
    return { size: qr.size, d: path };
  }, [uri]);
  return (
    <svg className="tf-qr" viewBox={`0 0 ${size} ${size}`} role="img" aria-label="QR code for your authenticator app" shapeRendering="crispEdges">
      <rect width={size} height={size} fill="#fff" />
      <path d={d} fill="#000" />
    </svg>
  );
}

/** Copies `text`; says so for a moment. A failed copy leaves `<key>:failed` until the next one. */
export function useCopy(): [string | null, (key: string, text: string) => Promise<void>] {
  const [copied, setCopied] = useState<string | null>(null);
  useEffect(() => {
    if (!copied || copied.endsWith(":failed")) return;
    const t = setTimeout(() => setCopied(null), 1600);
    return () => clearTimeout(t);
  }, [copied]);
  const copy = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(key);
    } catch {
      setCopied(`${key}:failed`);
    }
  };
  return [copied, copy];
}

/** Prints `html` from a hidden frame, so the page itself is not what gets printed. */
function printHtml(html: string) {
  const frame = document.createElement("iframe");
  frame.setAttribute("aria-hidden", "true");
  frame.style.cssText = "position:fixed;width:0;height:0;border:0;opacity:0";
  document.body.append(frame);
  const w = frame.contentWindow;
  if (!w) {
    frame.remove();
    return;
  }
  w.document.open();
  w.document.write(html);
  w.document.close();
  w.focus();
  w.print();
  setTimeout(() => frame.remove(), 1000);
}

/**
 * The backup codes, shown once: copy, download as `.txt`, print, and an "I saved them" checkbox
 * that unlocks Done. Until then the dialog cannot be dismissed.
 */
export function BackupCodesStep({
  codes,
  email,
  lead,
  onDone,
  layout = "dialog",
  doneLabel = "Done",
}: {
  codes: string[];
  email: string | null;
  lead: string;
  onDone: () => unknown;
  /** "page": the required setup's column (lead in the page heading, full-width Done). */
  layout?: "dialog" | "page";
  doneLabel?: string;
}) {
  const [saved, setSaved] = useState(false);
  const [copied, copy] = useCopy();
  const done = useRef<HTMLButtonElement>(null);

  const download = () => {
    const url = URL.createObjectURL(new Blob([backupCodesText(codes, email)], { type: "text/plain;charset=utf-8" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = BACKUP_CODES_FILE;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 0);
  };

  return (
    <>
      <div className={layout === "page" ? "tf-stack" : "tf-dialog__body tf-stack"}>
        {layout === "page" ? null : (
          <>
            <p className="tf-lead">{lead}</p>
            <Notice tone="warn" dismissible>
              You won’t see these codes again. Each one works once.
            </Notice>
          </>
        )}
        <ol className="tf-codes" aria-label="Backup codes">
          {codes.map((c, i) => (
            <li key={c}>
              <span className="tf-codes__n" aria-hidden="true">
                {i + 1}.
              </span>
              {c}
            </li>
          ))}
        </ol>
        <div className="tf-codes__act">
          <button type="button" className="ah-btn ah-btn--secondary ah-btn--sm" onClick={() => copy("codes", codes.join("\n"))}>
            {copied === "codes" ? "Copied" : "Copy codes"}
          </button>
          <button type="button" className="ah-btn ah-btn--secondary ah-btn--sm" onClick={download}>
            Download .txt
          </button>
          <button type="button" className="ah-btn ah-btn--secondary ah-btn--sm" onClick={() => printHtml(backupCodesPrintHtml(codes, email))}>
            Print
          </button>
        </div>
        {copied === "codes:failed" ? (
          <p className="ob-err" role="alert">
            Couldn’t copy. Download the codes or write them down instead.
          </p>
        ) : null}
        <label className="ob-keep tf-saved">
          <input
            type="checkbox"
            checked={saved}
            onChange={(e) => {
              setSaved(e.target.checked);
              if (e.target.checked) requestAnimationFrame(() => done.current?.focus());
            }}
          />
          <span>I saved my backup codes somewhere safe</span>
        </label>
      </div>
      {layout === "page" ? (
        <div className="sx-actions">
          <BusyButton disabled={!saved} onClick={onDone}>
            {doneLabel}
          </BusyButton>
        </div>
      ) : (
        <div className="tf-dialog__foot">
          <button ref={done} type="button" className="ah-btn ah-btn--primary ah-btn--sm" disabled={!saved} onClick={onDone}>
            {doneLabel}
          </button>
        </div>
      )}
    </>
  );
}
