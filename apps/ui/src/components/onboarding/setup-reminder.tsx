import Link from "next/link";
import { keysPath } from "@/lib/api-keys";
import { Notice } from "../notice";

/**
 * The reminder a project opens with when the URL asks for it (`?setup=later`): no
 * events arrive until the SDK or an exporter sends them with an ingest key, which Access → API keys
 * creates. Dismissing it hides it for this page view.
 */
export function SetupReminder({ project }: { project: string }) {
  return (
    <Notice tone="warn" dismissible>
      Finish setting up: add the APILens SDK with an ingest key to start seeing requests.{" "}
      <Link className="cp-link" href={keysPath(project)}>
        API keys
      </Link>
    </Notice>
  );
}
