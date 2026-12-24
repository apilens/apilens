"use client";

import { useState } from "react";
import type { Snippet } from "@/lib/install";
import { maskSecret } from "@/lib/mask";
import { CopyAction } from "./copy-action";
import { ObIcon } from "./onboarding/ob";
import "./code-block.css";

/**
 * A titled, copyable code snippet. With `secret`, that value is masked in the code (Datadog-style)
 * until the pointer is over the code or "Show key" is pressed; Copy always copies the real code.
 */
export function CodeBlock({ snippet, secret }: { snippet: Snippet; secret?: string }) {
  const [pinned, setPinned] = useState(false);
  const [hover, setHover] = useState(false);
  const masking = Boolean(secret) && !pinned && !hover;
  const shown = masking && secret ? snippet.code.split(secret).join(maskSecret(secret)) : snippet.code;
  return (
    <div className="ob-code ins-code">
      <div className="hd">
        <ObIcon name="code" />
        <span>{snippet.title}</span>
        {secret ? (
          <button type="button" className="ah-btn ah-btn--ghost ah-btn--sm ins-reveal" aria-pressed={pinned} onClick={() => setPinned((p) => !p)}>
            <ObIcon name="eye" />
            {pinned ? "Hide key" : "Show key"}
          </button>
        ) : null}
        <CopyAction ariaLabel={`Copy ${snippet.title}`} text={() => snippet.code} />
      </div>
      <pre tabIndex={0} onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)}>
        {shown}
      </pre>
    </div>
  );
}
