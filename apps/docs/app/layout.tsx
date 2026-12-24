import { RootProvider } from "fumadocs-ui/provider/next";
import type { Metadata } from "next";
import { Chakra_Petch, Plus_Jakarta_Sans } from "next/font/google";
import { appName, siteUrl } from "@/lib/shared";
import "./global.css";

const sans = Plus_Jakarta_Sans({ subsets: ["latin"], variable: "--font-jakarta" });
const wordmark = Chakra_Petch({
  subsets: ["latin"],
  weight: "700",
  variable: "--font-chakra",
});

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
    <html lang="en" className={`${sans.variable} ${wordmark.variable}`} suppressHydrationWarning>
      <body className="flex min-h-screen flex-col">
        <RootProvider>{children}</RootProvider>
      </body>
    </html>
  );
}
