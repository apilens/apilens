// Response headers every UI page and Route Handler carries (#1278 L3), set from next.config.ts.
// The CSP is a safe baseline rather than a nonce policy: Next.js streams its RSC payload and the
// theme/sidebar bootstraps as inline scripts, and nonces would force every page to render
// dynamically. So scripts stay 'self' + 'unsafe-inline', and the value is in what else it shuts:
// framing (clickjacking of sign-in and 2FA), plugins, <base> hijacking, and loads or connections
// to any origin the app does not use. Pure; no server imports.

/** Image origins the UI loads from: the simple-icons logos on the onboarding steps. */
const IMAGE_ORIGINS = ["https://cdn.jsdelivr.net"];

/** The Content-Security-Policy value. `dev` adds what `next dev` needs (eval for React's dev
 * tooling, the local Agentation notes server). */
export function contentSecurityPolicy(dev: boolean): string {
  const directives: [string, ...string[]][] = [
    ["default-src", "'self'"],
    ["script-src", "'self'", "'unsafe-inline'", ...(dev ? ["'unsafe-eval'"] : [])],
    // React `style` props and next/font's inline @font-face rules.
    ["style-src", "'self'", "'unsafe-inline'"],
    // data: for the CSS-inlined SVG icons, blob: for downloads made in the browser.
    ["img-src", "'self'", "data:", "blob:", ...IMAGE_ORIGINS],
    // next/font self-hosts the Google fonts under /_next/static.
    ["font-src", "'self'", "data:"],
    ["connect-src", "'self'", ...(dev ? ["http://localhost:4747", "ws://localhost:4747"] : [])],
    ["worker-src", "'self'", "blob:"],
    ["object-src", "'none'"],
    ["base-uri", "'self'"],
    ["frame-ancestors", "'none'"],
    // No form-action: Chrome applies it to the redirect after a submit, and sign-in posts end in
    // a redirect to Google or the organization's identity provider.
  ];
  return directives.map((d) => d.join(" ")).join("; ");
}

/** The headers, in the shape next.config.ts `headers()` takes. */
export function securityHeaders(dev: boolean): { key: string; value: string }[] {
  return [
    { key: "Content-Security-Policy", value: contentSecurityPolicy(dev) },
    { key: "X-Frame-Options", value: "DENY" },
    { key: "X-Content-Type-Options", value: "nosniff" },
    { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
    // The app uses none of these; WebAuthn (publickey-credentials-*) is left at its same-origin default.
    { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=(), payment=(), usb=()" },
  ];
}
