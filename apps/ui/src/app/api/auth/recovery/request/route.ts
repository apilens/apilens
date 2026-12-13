// POST /api/auth/recovery/request {email}: starts lost-device recovery (#321). Identity always
// answers `{sent: true}`, so this answers `{ok: true, next}` whether or not the account exists.
// The one exception is an address whose organization enforces single sign-on: those accounts
// recover through their admin, so this answers `{ok: false, code: "sso_required", org_name}` (R14),
// the organization's name read from the public SSO lookup (best effort).
import { type NextRequest, NextResponse } from "next/server";
import { callContext, email, fromError, readJson, success } from "@/lib/auth-routes";
import { identity, isApiError } from "@/lib/identity";
import { RECOVERY_PATH } from "@/lib/recovery-client";

export async function POST(req: NextRequest) {
  try {
    const body = await readJson(req);
    const address = email(body);
    try {
      await identity().recoveryRequest({ email: address }, callContext(req));
    } catch (err) {
      if (!isApiError(err) || err.code !== "sso_required") throw err;
      let orgName: string | undefined;
      try {
        orgName = (await identity().ssoLookup(address, callContext(req))).org_name;
      } catch {
        // The screen says "your organization" instead.
      }
      return NextResponse.json(
        { ok: false, code: "sso_required", ...(orgName ? { org_name: orgName } : {}) },
        { status: 403, headers: { "Cache-Control": "no-store" } },
      );
    }
    return success(RECOVERY_PATH);
  } catch (err) {
    return fromError(err);
  }
}
