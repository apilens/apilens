import type { Metadata } from "next";
import { Geist, Geist_Mono, Space_Grotesk } from "next/font/google";
import { ThemeProvider } from "next-themes";
import { Agentation } from "agentation";
import { SignInRecorder } from "@/components/sign-in-recorder";
import "./globals.css";

const sans = Geist({ subsets: ["latin"], variable: "--f-sans", display: "swap" });
const mono = Geist_Mono({ subsets: ["latin"], variable: "--f-mono", display: "swap" });
// The wordmark's face, as on apilens.ai (Space Grotesk Bold); the UI itself stays Geist.
const display = Space_Grotesk({ subsets: ["latin"], weight: ["700"], variable: "--f-display", display: "swap" });

export const metadata: Metadata = {
  title: { default: "APILens", template: "%s · APILens" },
  description: "Observability and API monitoring, instrumented with one SDK.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" suppressHydrationWarning className={`${sans.variable} ${mono.variable} ${display.variable}`}>
      <body>
        <ThemeProvider attribute="data-theme" themes={["dark", "light"]} defaultTheme="system" enableSystem disableTransitionOnChange>
          {children}
          <SignInRecorder />
        </ThemeProvider>
        {process.env.NODE_ENV === "development" && <Agentation appName="APILens" endpoint="http://localhost:4747" />}
      </body>
    </html>
  );
}
