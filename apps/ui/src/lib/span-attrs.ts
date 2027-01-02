// Span attribute conditions of the Traces page (`attr=key:op:value`, repeated): on the Spans view
// they narrow the spans; on the Traces view they keep traces that have one span meeting them all.
// The filter bar's "Span attribute" field is typed: `db.statement contains orders`,
// `http.status_code = 500`, `user.id exists`.

export type AttrOp = "eq" | "neq" | "contains" | "exists";

export interface AttrCond {
  key: string;
  op: AttrOp;
  /** "" for exists. */
  value: string;
}

/** How many conditions a page takes (the API's own limit). */
export const MAX_ATTRS = 10;
const KEY_RE = /^[A-Za-z0-9_.\-/@]{1,128}$/;
const OPS: readonly AttrOp[] = ["eq", "neq", "contains", "exists"];

/** Reads one `key:op:value`; null when it is not one the API takes. */
export function parseAttr(raw: string): AttrCond | null {
  const a = raw.indexOf(":");
  const b = a < 0 ? -1 : raw.indexOf(":", a + 1);
  const key = a < 0 ? raw : raw.slice(0, a);
  const op = (b < 0 ? raw.slice(a + 1) : raw.slice(a + 1, b)) as AttrOp;
  const value = b < 0 ? "" : raw.slice(b + 1);
  if (a < 0 || !KEY_RE.test(key) || !OPS.includes(op)) return null;
  if (op === "exists") return { key, op, value: "" };
  if (value === "" || value.length > 1024) return null;
  return { key, op, value };
}

/** The URL's (and the API's) form of a condition. */
export const encodeAttr = (c: AttrCond): string => (c.op === "exists" ? `${c.key}:exists` : `${c.key}:${c.op}:${c.value}`);

/** The page's conditions from its `attr` params, unreadable ones and repeats left out, at most MAX_ATTRS. */
export function parseAttrs(v: string | string[] | undefined): string[] {
  const all = Array.isArray(v) ? v : v ? [v] : [];
  const out: string[] = [];
  for (const raw of all) {
    const c = parseAttr(raw.trim());
    const enc = c && encodeAttr(c);
    if (enc && !out.includes(enc) && out.length < MAX_ATTRS) out.push(enc);
  }
  return out;
}

/** The operator as a pill writes it. */
export const OP_WORDS: Record<AttrOp, string> = { eq: "=", neq: "≠", contains: "contains", exists: "exists" };

/** "db.statement contains orders", as the menu and a pill's tooltip say it. */
export const attrText = (c: AttrCond): string => (c.op === "exists" ? `${c.key} exists` : `${c.key} ${OP_WORDS[c.op]} ${c.value}`);

/** What the bar's input holds while editing the condition: `key op value`. */
export const attrInput = (c: AttrCond): string => (c.op === "exists" ? `${c.key} exists` : `${c.key} ${c.op === "eq" ? "=" : c.op === "neq" ? "!=" : "contains"} ${c.value}`);

/** The words a typed operator may be. */
const TYPED_OPS: Record<string, AttrOp> = { "=": "eq", "==": "eq", is: "eq", "!=": "neq", "≠": "neq", "<>": "neq", not: "neq", contains: "contains", "~": "contains", has: "contains", exists: "exists" };

/**
 * What has been typed so far: just a key (or part of one), a key and an operator, or a whole
 * condition. `key op` with no value yet is `stage: "value"`.
 */
export type AttrTyping = { stage: "key"; key: string } | { stage: "op"; key: string } | { stage: "value"; key: string; op: AttrOp; value: string };

export function readTyping(text: string): AttrTyping {
  const t = text.replace(/^\s+/, "");
  const m = /^(\S+)(\s+)?(\S+)?(?:\s+([\s\S]*))?$/.exec(t);
  if (!m) return { stage: "key", key: "" };
  const [, key, gap, opWord, rest] = m;
  if (!gap) return { stage: "key", key };
  if (!opWord) return { stage: "op", key };
  const op = TYPED_OPS[opWord.toLowerCase()];
  if (!op) return { stage: "op", key };
  return { stage: "value", key, op, value: op === "exists" ? "" : (rest ?? "").trim() };
}

/** A finished condition from what was typed, or null while it is not one yet. */
export function typedCond(text: string): AttrCond | null {
  const r = readTyping(text);
  if (r.stage !== "value") return null;
  return parseAttr(r.op === "exists" ? `${r.key}:exists` : `${r.key}:${r.op}:${r.value}`);
}
