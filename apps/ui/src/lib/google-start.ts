import "server-only";
// Whether this deployment offers Google sign-in, and where it starts (identity's public URL).
import { env } from "./env";
import { contextFromHeaders, identity } from "./identity";

/** Identity's Google start URL, or undefined when Google isn't configured or identity can't say. */
export async function googleStart(headers: Headers): Promise<string | undefined> {
  try {
    const p = await identity().providers(contextFromHeaders(headers));
    return p.google ? `${env().publicApiUrl.replace(/\/+$/, "")}/api/v1/auth/google/start` : undefined;
  } catch {
    return undefined;
  }
}
