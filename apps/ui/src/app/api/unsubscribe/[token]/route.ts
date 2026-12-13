// POST /api/unsubscribe/{token}: one-click unsubscribe (RFC 8058). Mail clients POST
// `List-Unsubscribe=One-Click` here, the URL in an alert email's List-Unsubscribe header, with no
// session and no page; it stops that channel's emails to that address. Answers 200, or 404 for a
// link that no longer works.
import { type NextRequest, NextResponse } from "next/server";
import { contextFromHeaders, identity, isApiError } from "@/lib/identity";

export async function POST(req: NextRequest, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  try {
    await identity().unsubscribeEmail(token, contextFromHeaders(req.headers));
    return new NextResponse(null, { status: 200 });
  } catch (err) {
    if (!isApiError(err)) throw err;
    const status = err.code === "invalid_token" ? 404 : err.code === "rate_limited" ? 429 : 502;
    return new NextResponse(null, { status });
  }
}
