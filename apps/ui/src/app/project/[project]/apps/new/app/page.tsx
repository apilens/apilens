import type { Metadata } from "next";
import AppPage, { generateMetadata as appMetadata } from "../../[app]/page";

// The page of an app named `new`: `apps/new` is Connect an app, so appHref sends this one app here.
type Params = { project: string };

export async function generateMetadata({ params }: { params: Promise<Params> }): Promise<Metadata> {
  const { project } = await params;
  return appMetadata({ params: Promise.resolve({ project, app: "new" }) });
}

export default async function NewNamedAppPage({ params }: { params: Promise<Params> }) {
  const { project } = await params;
  return AppPage({ params: Promise.resolve({ project, app: "new" }) });
}
