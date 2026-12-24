import type { LoaderPlugin } from "fumadocs-core/source";
import { icons } from "lucide-react";
import { createElement, type ReactNode } from "react";
import { platforms } from "./platforms";

/** A platform's logo in its brand colour, drawn at the sidebar's icon size. */
function platformIcon(id: string): ReactNode | undefined {
  const icon = platforms.find((p) => p.id === id)?.icon;
  if (!icon) return;
  return (
    <svg viewBox="0 0 24 24" fill={icon.color} aria-hidden="true">
      <path d={icon.path} />
    </svg>
  );
}

function resolveIcon(name: string): ReactNode | undefined {
  const platform = platformIcon(name);
  if (platform) return platform;
  const Icon = icons[name as keyof typeof icons];
  if (Icon) return createElement(Icon);
  console.warn(`[icons] Unknown icon: ${name}`);
}

/** meta.json / frontmatter `icon`: a platform id (python, node, java) or a Lucide icon name. */
export function iconsPlugin(): LoaderPlugin {
  function replace<T extends { icon?: ReactNode }>(node: T): T {
    if (typeof node.icon === "string") node.icon = resolveIcon(node.icon);
    return node;
  }
  return {
    name: "apilens:icons",
    transformPageTree: { file: replace, folder: replace, separator: replace },
  };
}
