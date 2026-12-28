import { LoadingState } from "@/components/states";
import "@/components/settings/settings.css";

// While an Access sub-page loads (#1051): only the content pane changes; the shell and the section
// menu (from `../layout.tsx`) stay as they are. The tab's own title comes with the tab.
export default function Loading() {
  return (
    <div className="page page--measure page--wide st">
      <LoadingState label="Loading…" />
    </div>
  );
}
