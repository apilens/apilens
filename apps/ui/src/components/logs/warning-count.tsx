import { warningsLabel } from "@/lib/log-counts";

/** A row's WARNING-and-above Application logs, linking to them in Logs; a zero is plain text, a dash is unread. */
export function WarningCount({ n, href }: { n: number | null; href: string }) {
  if (n === null) return <span className="tr-muted">–</span>;
  if (n === 0) return <span className="tr-muted">0</span>;
  return (
    <a className="tr-drill" href={href} title="See these logs in Logs" aria-label={`${warningsLabel(n)} logs at warning or above: open them in Logs`}>
      {warningsLabel(n)}
    </a>
  );
}
