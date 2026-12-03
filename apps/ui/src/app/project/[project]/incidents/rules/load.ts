import "server-only";

// Reads of the alert rules pages (#610), as the signed-in user: the project's apps and recent
// environments, its channels and the consumer groups the SDK reported lately (the group field
// suggests them). Each read is null when the API could not answer.
import { type NamedApp, type NotificationChannel, identity } from "@/lib/identity";
import { read } from "@/lib/server-read";

/** How many of the groups seen, busiest first, the group field suggests. */
const GROUP_SUGGESTIONS = 500;

/** The project's apps and recent environments (`GET /project`); empty when unknown. */
export async function loadApps(project: string, next: string): Promise<{ apps: NamedApp[]; environments: string[] }> {
  const res = await read(next, (o) => identity().projectApps(project, o));
  return res === null || res === 404 ? { apps: [], environments: [] } : { apps: res.apps ?? [], environments: res.environments ?? [] };
}

/** App id → its name, for labels. */
export const appNames = (apps: NamedApp[]): Record<string, string> => Object.fromEntries(apps.map((a) => [a.id, a.name || a.slug]));

export interface EditorData {
  apps: NamedApp[];
  environments: string[];
  channels: NotificationChannel[] | null;
  /** SDK consumer group names seen in the last 7 days, sorted. */
  groups: string[] | null;
}

export async function loadEditorData(project: string, contextEnvironments: string[], next: string): Promise<EditorData> {
  const [{ apps, environments }, channels, groups] = await Promise.all([
    loadApps(project, next),
    read(next, (o) => identity().listChannels(project, o)),
    read(next, (o) => identity().listConsumerGroupTraffic(project, { range: "7d", sort: "requests", limit: GROUP_SUGGESTIONS }, o)),
  ]);
  return {
    apps,
    environments: [...new Set([...environments, ...contextEnvironments])].sort(),
    channels: channels === null || channels === 404 ? null : (channels.channels ?? []),
    groups: groups === null || groups === 404 ? null : (groups.groups ?? []).map((g) => g.group).sort((a, b) => a.localeCompare(b)),
  };
}
