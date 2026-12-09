// The first and last name on sign up (Figma 87:1008, G5 `119:11312`, G6 `119:11395`). The first
// name is required; each is at most 100 characters once trimmed, which is what identity keeps.
//
// Client-safe: no server imports.

/** Longest first or last name, in characters, after trimming. */
export const MAX_NAME_LENGTH = 100;

/** The error under a name field, or null when it is fine. */
export function nameError(value: string, required: boolean): string | null {
  const name = value.trim();
  if (required && name === "") return "Enter your first name.";
  if ([...name].length > MAX_NAME_LENGTH) return `Use ${MAX_NAME_LENGTH} characters or fewer.`;
  return null;
}

export interface SignUpNames {
  first: string;
  last: string;
}

/** Errors for both fields; `ok` when sign up may go on. */
export function checkNames({ first, last }: SignUpNames): { first: string | null; last: string | null; ok: boolean } {
  const f = nameError(first, true);
  const l = nameError(last, false);
  return { first: f, last: l, ok: f === null && l === null };
}
