import Link from "next/link";
import { connectPath } from "@/lib/landing";
import { Notice } from "../notice";

/**
 * The reminder a project opens with when the URL asks for it (`?setup=later`): no events arrive
 * until an SDK sends them, so it links back to Connect an app. Dismissing it hides it for this page
 * view.
 */
export function SetupReminder({ project }: { project: string }) {
  return (
    <Notice tone="warn" dismissible>
      Finish setting up: add the APILens SDK to an app to start seeing requests.{" "}
      <Link className="cp-link" href={connectPath(project)}>
        Connect an app
      </Link>
    </Notice>
  );
}
