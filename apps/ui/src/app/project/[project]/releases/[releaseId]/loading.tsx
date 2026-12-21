import { ReleaseSkeleton } from "@/components/releases/skeleton";

// While a release loads: its tiles and the tab's rows as placeholders.
export default function Loading() {
  return <ReleaseSkeleton />;
}
