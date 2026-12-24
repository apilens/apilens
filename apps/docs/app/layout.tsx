import { RootProvider } from "fumadocs-ui/provider/next";
import type { Metadata } from "next";
import { Geist, Geist_Mono, Space_Grotesk } from "next/font/google";
import { appName, siteUrl } from "@/lib/shared";
import "./global.css";

// The app's faces (apps/ui/src/app/layout.tsx): Geist for text, Geist Mono for code and
// Space Grotesk Bold for the wordmark.
const sans = Geist({ subsets: ["latin"], variable: "--f-sans", display: "swap" });
const mono = Geist_Mono({ subsets: ["latin"], variable: "--f-mono", display: "swap" });
const wordmark = Space_Grotesk({ subsets: ["latin"], weight: ["700"], variable: "--f-wordmark", display: "swap" });

export const metadata: Metadata = {
  metadataBase: new URL(siteUrl),
  title: { default: `${appName} docs`, template: `%s | ${appName}` },
  description: "Set up apiLens and get the most out of API monitoring.",
  icons: {
    icon: [
      { url: "/logo/favicon/favicon.svg", type: "image/svg+xml" },
      { url: "/logo/favicon/favicon-96x96.png", sizes: "96x96", type: "image/png" },
    ],
    shortcut: "/logo/favicon/favicon.ico",
    apple: "/logo/favicon/apple-touch-icon.png",
  },
};

export default function Layout({ children }: LayoutProps<"/">) {
  return (
    <html lang="en" className={`${sans.variable} ${mono.variable} ${wordmark.variable}`} suppressHydrationWarning>
      <body className="flex min-h-screen flex-col">
        <RootProvider>{children}</RootProvider>
      </body>
    </html>
  );
}
