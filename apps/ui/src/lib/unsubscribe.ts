// The alert email unsubscribe link (`/unsubscribe/{token}`): the sentences its page shows.

/** The sentence for an unsubscribe failure, by identity's problem code. */
export function unsubscribeError(code: string | undefined): string {
  switch (code) {
    case "invalid_token":
      return "This link doesn't work any more. The channel or its project may have been deleted.";
    case "rate_limited":
      return "Too many tries from your network. Wait a minute and try again.";
    default:
      return "Something went wrong on our side. Try again in a moment.";
  }
}
