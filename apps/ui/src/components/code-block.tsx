"use client";

import type { Snippet } from "@/lib/install";
import { CopyAction } from "./copy-action";
import { ObIcon } from "./onboarding/ob";
import "./code-block.css";

export function CodeBlock({ snippet }: { snippet: Snippet }) {
  return (
    <div className="ob-code ins-code">
      <div className="hd">
        <ObIcon name="code" />
        <span>{snippet.title}</span>
        <CopyAction ariaLabel={`Copy ${snippet.title}`} text={() => snippet.code} />
      </div>
      <pre tabIndex={0}>{snippet.code}</pre>
    </div>
  );
}
