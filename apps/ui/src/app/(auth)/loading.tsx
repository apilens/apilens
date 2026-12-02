import { ObSkeleton } from "@/components/onboarding/ob";

// Every auth and onboarding step shows the card's skeleton while the next one renders.
export default function Loading() {
  return <ObSkeleton />;
}
