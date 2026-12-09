/** How many digits an email or authenticator code has. */
export const CODE_LENGTH = 6;

/**
 * The digits of a typed or pasted code, at most `length`. Spaces, dashes and any other text a
 * paste brings ("Your code is 482 913.") are dropped; full-width digits from some keyboards and
 * mail clients count as their ASCII twins.
 */
export function normaliseCode(text: string, length = CODE_LENGTH): string {
  return text.normalize("NFKC").replace(/\D/g, "").slice(0, length);
}

/** The entry that just filled the last box: the moment a code submits itself. */
export function completesCode(previous: string, next: string, length = CODE_LENGTH): boolean {
  return next.length === length && previous.length < length;
}
