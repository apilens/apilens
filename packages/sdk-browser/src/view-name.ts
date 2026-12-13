const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isId(segment: string): boolean {
  return (
    /^\d+$/.test(segment) ||
    UUID.test(segment) ||
    /^[0-9a-f]{16,}$/i.test(segment) ||
    // Token-like: 16+ base64url characters with a digit, and either an upper
    // case letter or no separators. A lower case slug with dashes stays as is.
    (/^[\w-]{16,}$/.test(segment) && /\d/.test(segment) && (/[A-Z]/.test(segment) || !/[-_]/.test(segment)))
  );
}

/**
 * Default view name: the pathname with id-looking segments replaced by `{id}`
 * (all digits, a UUID, or a hex/base64url token of 16 characters or more).
 */
export function defaultViewName(pathname: string): string {
  return pathname
    .split("/")
    .map((segment) => (isId(segment) ? "{id}" : segment))
    .join("/");
}
