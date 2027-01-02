import type { ReactNode } from "react";
import type { FieldKey } from "@/lib/explore-query";
import { Icon } from "../icons";

// The add-filter popover's icons (Figma 5.1 Explore, Popover/Explore/Add filter): Lucide shapes
// (ISC, 24 grid) drawn by .cp-ic like components/icons.tsx, for the shapes that set lacks.
const SHAPES = {
  filter: <polygon points="22 3 2 3 10 12.46 10 19 14 21 14 12.46 22 3" />,
  triangleAlert: (
    <>
      <path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3" />
      <path d="M12 9v4" />
      <path d="M12 17h.01" />
    </>
  ),
  circleX: (
    <>
      <circle cx="12" cy="12" r="10" />
      <path d="m15 9-6 6" />
      <path d="m9 9 6 6" />
    </>
  ),
  terminal: (
    <>
      <polyline points="4 17 10 11 4 5" />
      <line x1="12" x2="20" y1="19" y2="19" />
    </>
  ),
  gauge: (
    <>
      <path d="m12 14 4-4" />
      <path d="M3.34 19a10 10 0 1 1 17.32 0" />
    </>
  ),
  user: (
    <>
      <path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2" />
      <circle cx="12" cy="7" r="4" />
    </>
  ),
  route: (
    <>
      <circle cx="6" cy="19" r="3" />
      <path d="M9 19h8.5a3.5 3.5 0 0 0 0-7h-11a3.5 3.5 0 0 1 0-7H15" />
      <circle cx="18" cy="5" r="3" />
    </>
  ),
  hash: (
    <>
      <line x1="4" x2="20" y1="9" y2="9" />
      <line x1="4" x2="20" y1="15" y2="15" />
      <line x1="10" x2="8" y1="3" y2="21" />
      <line x1="16" x2="14" y1="3" y2="21" />
    </>
  ),
  database: (
    <>
      <ellipse cx="12" cy="5" rx="9" ry="3" />
      <path d="M3 5V19A9 3 0 0 0 21 19V5" />
      <path d="M3 12A9 3 0 0 0 21 12" />
    </>
  ),
  code: (
    <>
      <path d="m18 16 4-4-4-4" />
      <path d="m6 8-4 4 4 4" />
      <path d="m14.5 4-5 16" />
    </>
  ),
} satisfies Record<string, ReactNode>;

export type FilterIconName = keyof typeof SHAPES;

export function FilterIcon({ name }: { name: FilterIconName }) {
  return (
    <svg className="cp-ic" viewBox="0 0 24 24" aria-hidden="true">
      {SHAPES[name]}
    </svg>
  );
}

/** A field's icon in the Fields list (Figma: Endpoint and App a box, Level a warning, Status a crossed circle, Method a prompt, Environment settings, Consumer a person, Latency a gauge, a request field a search). */
export function FieldIcon({ field }: { field: FieldKey | string }) {
  switch (field) {
    case "level":
      return <FilterIcon name="triangleAlert" />;
    case "status":
      return <FilterIcon name="circleX" />;
    case "method":
      return <FilterIcon name="terminal" />;
    case "env":
      return <Icon name="settings" />;
    case "consumer":
      return <FilterIcon name="user" />;
    case "consumer_group":
      return <Icon name="users" />;
    case "latency":
    case "db_ms":
    case "http_ms":
      return <FilterIcon name="gauge" />;
    case "time-range":
      return <Icon name="clock" />;
    case "path":
    case "app":
    case "url":
      return <Icon name="box" />;
    default:
      return <Icon name="explore" />;
  }
}
