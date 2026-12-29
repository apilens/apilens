import type { Metadata } from "next";
import { Geist, Geist_Mono, Space_Grotesk } from "next/font/google";
import { Agentation } from "agentation";
import { SidebarScript } from "@/components/sidebar-script";
import { SignInRecorder } from "@/components/sign-in-recorder";
import { ThemeProvider } from "@/components/theme-provider";
import "./globals.css";

const sans = Geist({ subsets: ["latin"], variable: "--f-sans", display: "swap" });
const mono = Geist_Mono({ subsets: ["latin"], variable: "--f-mono", display: "swap" });
// The wordmark's face, as on apilens.ai (Space Grotesk Bold); the UI itself stays Geist.
const wordmark = Space_Grotesk({ subsets: ["latin"], weight: ["700"], variable: "--f-wordmark", display: "swap" });

export const metadata: Metadata = {
  title: { default: "APILens", template: "%s · APILens" },
  description: "Observability and API monitoring, instrumented with one SDK.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" suppressHydrationWarning className={`${sans.variable} ${mono.variable} ${wordmark.variable}`}>
      <body>
        <SidebarScript />
        <ThemeProvider>
          {children}
          <SignInRecorder />
        </ThemeProvider>
        {process.env.NODE_ENV === "development" && <Agentation appName="APILens" endpoint="http://localhost:4747" />}
      </body>
    </html>
  );
}
