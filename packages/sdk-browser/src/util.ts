function randomBytes(n: number): Uint8Array {
  const bytes = new Uint8Array(n);
  const c = globalThis.crypto;
  if (c && c.getRandomValues) c.getRandomValues(bytes);
  else for (let i = 0; i < n; i++) bytes[i] = (Math.random() * 256) | 0;
  return bytes;
}

/** `n` random bytes as lowercase hex. */
export function hex(n: number, bytes = randomBytes(n)): string {
  let out = "";
  for (let i = 0; i < n; i++) out += (bytes[i] + 256).toString(16).slice(1);
  return out;
}

/** UUID v4. `crypto.randomUUID` only exists in secure contexts, hence the fallback. */
export function uuid(): string {
  try {
    const c = globalThis.crypto;
    if (c && c.randomUUID) return c.randomUUID();
  } catch {
    // fall through
  }
  const b = randomBytes(16);
  b[6] = (b[6] & 15) | 64;
  b[8] = (b[8] & 63) | 128;
  return hex(16, b).replace(/^(.{8})(.{4})(.{4})(.{4})/, "$1-$2-$3-$4-");
}

export const cut = (s: string, max: number): string => (s.length > max ? s.slice(0, max) : s);

/** A string for any value, without throwing. */
export function safeString(v: unknown): string {
  try {
    if (typeof v === "string") return v;
    const json = typeof v === "object" && v ? JSON.stringify(v) : undefined;
    return json === undefined ? String(v) : json;
  } catch {
    return "[unserializable]";
  }
}

/** UTF-8 size of a string. */
export function byteLength(s: string): number {
  return typeof TextEncoder === "undefined" ? s.length * 3 : new TextEncoder().encode(s).length;
}

/**
 * Replace `obj[key]` with `make(original)`. The returned function puts the
 * original back exactly (an own property stays one, an inherited one is
 * uncovered again), unless someone else has patched over us since.
 */
export function patch<T extends object, K extends keyof T>(obj: T, key: K, make: (original: T[K]) => T[K]): () => void {
  const own = Object.prototype.hasOwnProperty.call(obj, key);
  const original = obj[key];
  const wrapped = make(original);
  obj[key] = wrapped;
  return () => {
    if (obj[key] !== wrapped) return;
    if (own) obj[key] = original;
    else delete obj[key];
  };
}
