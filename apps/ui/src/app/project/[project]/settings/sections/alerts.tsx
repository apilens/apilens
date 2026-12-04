import { ChannelsSettings } from "@/components/alerts/channels";
import { ComingSoonCard } from "@/components/coming-soon/coming-soon";
import { PageHeader } from "@/components/page-header";
import { getSession } from "@/lib/auth/server";
import { PROJECT_SETTINGS } from "@/lib/data";
import { type NotificationChannel, identity, isApiError } from "@/lib/identity";
import { released } from "@/lib/scope";
import { isSessionExpired, redirectToRefresh } from "@/lib/server-session";
import type { SectionContext } from "./types";

/** `GET /projects/{slug}/alerts/channels`, or null when the API could not answer or the section is not released. */
export async function load({ project, context, next }: SectionContext): Promise<NotificationChannel[] | null> {
  if (!released(context, "notification_channels")) return null;
  const session = await getSession();
  try {
    return (await session.call((o) => identity().listChannels(project, o))).channels ?? [];
  } catch (err) {
    if (isSessionExpired(err)) redirectToRefresh(next);
    if (isApiError(err)) return null;
    throw err;
  }
}

export function render(channels: NotificationChannel[] | null, { project, context, search }: SectionContext) {
  if (!released(context, "notification_channels")) {
    return (
      <div className="page page--measure cs-soon cs-soon--section">
        <PageHeader title={PROJECT_SETTINGS.label} lead={PROJECT_SETTINGS.lead} section="Notification channels" className="os-head" />
        <ComingSoonCard
          project={project}
          heading="none"
          title="Notification channels"
          blurb="Where alert notifications go: email, Slack, Microsoft Teams and webhooks, with a test send for each."
        />
      </div>
    );
  }
  return <ChannelsSettings project={project} channels={channels} search={search} />;
}
