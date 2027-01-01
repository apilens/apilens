// GET /auth/start?to=<identity start URL>: every Google and SSO sign-in begins here, so it is bound
// to this browser before it goes on to identity (login CSRF guard, #1278 M5). Public in the auth
// gate (`/auth`). See `lib/sign-in-start.ts`.
import type { NextRequest } from "next/server";
import { startSignIn } from "@/lib/sign-in-start";

export async function GET(req: NextRequest) {
  return startSignIn(req);
}
