"use client";

import Link from "next/link";
import type { ReactNode } from "react";
import { aiPricingHref } from "@/lib/ai-pricing";
import { useCan } from "@/lib/permissions";

/**
 * "Set price" (spec C1): opens Project settings → AI pricing with the add form on a model whose
 * calls have no known price. Shown to those who can change prices (project admins); for everyone
 * else the cost stays "unpriced" with no link.
 */
export function SetPriceLink({ project, provider, model, children, className = "" }: { project: string; provider: string; model: string; children?: ReactNode; className?: string }) {
  const { allowed } = useCan("capture.manage");
  if (!allowed) return null;
  return (
    <Link href={aiPricingHref(project, { provider, model })} prefetch={false} className={`ai-setprice${className ? ` ${className}` : ""}`} aria-label={`${typeof children === "string" ? children : "Set price"} for ${model}`}>
      {children ?? "Set price"}
    </Link>
  );
}

/** The unpriced models of the overview's note, each with its "Set price" link, for admins. */
export function SetPriceList({ project, models }: { project: string; models: { provider: string; model: string; calls: number }[] }) {
  const { allowed } = useCan("capture.manage");
  if (!allowed || models.length === 0) return null;
  return (
    <ul className="ai-setprices" aria-label="Set a price for the unpriced models">
      {models.slice(0, 5).map((m) => (
        <li key={`${m.provider}/${m.model}`}>
          <code>{m.model}</code> <span className="tr-muted">{m.provider}</span>{" "}
          <SetPriceLink project={project} provider={m.provider} model={m.model} />
        </li>
      ))}
    </ul>
  );
}
