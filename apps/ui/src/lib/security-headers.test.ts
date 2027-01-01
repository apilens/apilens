import { describe, expect, it } from "vitest";
import { contentSecurityPolicy, securityHeaders } from "./security-headers";

const directive = (csp: string, name: string) => csp.split("; ").find((d) => d.startsWith(`${name} `));

describe("contentSecurityPolicy", () => {
  it("never lets the UI be framed", () => {
    expect(directive(contentSecurityPolicy(false), "frame-ancestors")).toBe("frame-ancestors 'none'");
  });

  it("shuts plugins and <base> hijacking", () => {
    const csp = contentSecurityPolicy(false);
    expect(directive(csp, "object-src")).toBe("object-src 'none'");
    expect(directive(csp, "base-uri")).toBe("base-uri 'self'");
  });

  it("allows eval and the local notes server only in development", () => {
    expect(contentSecurityPolicy(false)).not.toContain("unsafe-eval");
    expect(contentSecurityPolicy(false)).not.toContain("localhost");
    expect(directive(contentSecurityPolicy(true), "script-src")).toContain("'unsafe-eval'");
    expect(directive(contentSecurityPolicy(true), "connect-src")).toContain("http://localhost:4747");
  });

  it("keeps connections on this origin in production", () => {
    expect(directive(contentSecurityPolicy(false), "connect-src")).toBe("connect-src 'self'");
  });
});

describe("securityHeaders", () => {
  it("sends the anti-framing, sniffing, referrer and permissions headers", () => {
    const byKey = Object.fromEntries(securityHeaders(false).map((h) => [h.key, h.value]));
    expect(byKey["X-Frame-Options"]).toBe("DENY");
    expect(byKey["X-Content-Type-Options"]).toBe("nosniff");
    expect(byKey["Referrer-Policy"]).toBe("strict-origin-when-cross-origin");
    expect(byKey["Permissions-Policy"]).toContain("camera=()");
    expect(byKey["Content-Security-Policy"]).toBe(contentSecurityPolicy(false));
  });
});
