"use client";

import { ThemeProvider as NextThemes } from "next-themes";

/**
 * The app's theme (dark, light or the system's). next-themes sets the theme before paint with an
 * inline script; React warns about a script it renders in the browser, where the script has already
 * run from the server's HTML, so there it is given a type that is not run.
 */
export function ThemeProvider({ children }: { children: React.ReactNode }) {
  return (
    <NextThemes attribute="data-theme" themes={["dark", "light"]} defaultTheme="system" enableSystem disableTransitionOnChange scriptProps={typeof window === "undefined" ? undefined : { type: "application/json" }}>
      {children}
    </NextThemes>
  );
}
