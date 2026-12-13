// Opening an organization from Welcome (an invitation accepted, or one the user already belongs
// to): the sentence Welcome shows when that failed. Pure, so it can be unit tested.

/** The sentence Welcome shows when opening `orgName` failed with API error `code`. */
export function joinError(code: string, orgName: string): string {
  switch (code) {
    case "forbidden":
    case "not_found":
      return `You can no longer join ${orgName}. You may have been removed, or it was deleted.`;
    case "network_error":
    case "timeout":
    case "unavailable":
      return "We couldn’t reach APILens. Check your connection and try again.";
    default:
      return "Something went wrong. Try again in a moment.";
  }
}
