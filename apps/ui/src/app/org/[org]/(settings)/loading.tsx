import { LoadingState } from "@/components/states";

// While an Organization settings page loads (#1051): only the content pane changes; the shell and
// the section menu (from `layout.tsx`) stay as they are. No title: which section is loading is
// not known here, and the section menu already names the area.
export default function Loading() {
  return (
    <div className="page page--narrow os">
      <LoadingState label="Loading organization settings…" variant="form" />
    </div>
  );
}
