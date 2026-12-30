// A span's name as the waterfall writes it: short enough to read in its column. A SQL statement
// becomes its operation and table (`UPDATE products`), an outgoing call its method and path with
// the host beside it; anything else stays as named. The full name stays in the row's tooltip and
// the span's details.

export interface SpanTitle {
  /** What the row says. */
  title: string;
  /** A muted word after it (the host an HTTP call went to), or "". */
  detail: string;
}

const SQL_TABLE: [RegExp, string][] = [
  [/^\s*select\b[\s\S]*?\bfrom\s+([`"[\]\w.]+)/i, "SELECT"],
  [/^\s*insert\s+into\s+([`"[\]\w.]+)/i, "INSERT"],
  [/^\s*update\s+([`"[\]\w.]+)/i, "UPDATE"],
  [/^\s*delete\s+from\s+([`"[\]\w.]+)/i, "DELETE"],
  [/^\s*merge\s+into\s+([`"[\]\w.]+)/i, "MERGE"],
];
const unquote = (t: string) => t.replace(/[`"[\]]/g, "");

export function spanTitle(name: string): SpanTitle {
  const n = name.trim();
  for (const [re, op] of SQL_TABLE) {
    const m = re.exec(n);
    if (m) return { title: `${op} ${unquote(m[1])}`, detail: "" };
  }
  // `POST http://inventory:3000/reservations?x=1` → `POST /reservations`, host `inventory:3000`.
  const call = /^([A-Z]+)\s+(https?:\/\/[^\s]+)$/.exec(n);
  if (call) {
    try {
      const u = new URL(call[2]);
      return { title: `${call[1]} ${u.pathname || "/"}`, detail: u.host };
    } catch {}
  }
  return { title: n, detail: "" };
}
