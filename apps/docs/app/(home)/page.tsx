import type { Metadata } from "next";
import { PlatformGrid } from "@/components/platform-grid";
import { platforms } from "@/lib/platforms";

export const metadata: Metadata = {
  title: { absolute: "apiLens docs" },
  description: "Set up apiLens in your app and see every API request, trace and error.",
};

export default function HomePage() {
  return (
    <main className="mx-auto w-full max-w-5xl px-4 pb-24 sm:px-6">
      <header className="flex flex-col items-center pt-16 pb-14 text-center sm:pt-24">
        <img src="/brand/eagle-light-64.png" alt="" width={56} height={56} className="dark:hidden" />
        <img
          src="/brand/eagle-dark-64.png"
          alt=""
          width={56}
          height={56}
          className="hidden dark:block"
        />
        <h1 className="mt-6 text-4xl font-bold tracking-tight sm:text-5xl">Get started with apiLens</h1>
        <p className="mt-4 max-w-xl text-lg text-fd-muted-foreground">
          Add a few lines to your app and see every API request, trace and error in one place.
        </p>
      </header>
      <PlatformGrid platforms={platforms} />
    </main>
  );
}
