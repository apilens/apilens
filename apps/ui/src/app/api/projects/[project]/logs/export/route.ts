// GET /api/projects/{slug}/logs/export?<logs state>&format=csv|jsonl: the logs of the Logs page's
// state (ADR 0025), newest first, at most 10,000, as a file, read page by page from `GET /logs` as
// the signed-in user. CSV has the list's columns; JSONL a JSON object per log with every column
// of the list. Answers `{ok: false, code}` on an error before the first byte.
import { type NextRequest, NextResponse } from "next/server";
import { isProjectSlug } from "@/lib/api-keys";
import { InputError, ROUTE_ERROR_CODES, checkRequest, fromError } from "@/lib/auth-routes";
import { paramsRecord } from "@/lib/explore-query";
import { type LogRow, identity } from "@/lib/identity";
import { LOG_EXPORT_MAX, logCsvHeader, logCsvLine, logsParams, parseLogsQuery } from "@/lib/logs";
import { isSessionExpired, withSession } from "@/lib/server-session";

const PAGE = 500;

export async function GET(req: NextRequest, { params }: { params: Promise<{ project: string }> }) {
  const { project } = await params;
  return withSession(req, async (session) => {
    try {
      checkRequest(req);
      if (!isProjectSlug(project)) throw new InputError(422, ROUTE_ERROR_CODES.validation, "invalid project");
      const sp = req.nextUrl.searchParams;
      const format = sp.get("format") === "jsonl" ? "jsonl" : "csv";
      const q = parseLogsQuery(paramsRecord(sp));
      const rows: LogRow[] = [];
      let cursor = "";
      while (rows.length < LOG_EXPORT_MAX) {
        const page = await session.call((o) => identity().logs(project, { ...logsParams({ ...q, cursor }), limit: PAGE }, o));
        rows.push(...(page.logs ?? []));
        cursor = page.next_cursor ?? "";
        if (!cursor) break;
      }
      const out = rows.slice(0, LOG_EXPORT_MAX);
      const body = format === "jsonl" ? out.map((r) => JSON.stringify(r)).join("\n") : [logCsvHeader(q.cols), ...out.map((r) => logCsvLine(r, q.cols))].join("\r\n");
      const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-");
      return new NextResponse(body, {
        headers: {
          "Content-Type": format === "jsonl" ? "application/x-ndjson; charset=utf-8" : "text/csv; charset=utf-8",
          "Content-Disposition": `attachment; filename="${project}-logs-${stamp}.${format}"`,
          "Cache-Control": "no-store",
        },
      });
    } catch (err) {
      if (isSessionExpired(err)) throw err;
      return fromError(err);
    }
  });
}
