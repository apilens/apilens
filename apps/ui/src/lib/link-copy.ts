// Copy of the magic-link screens (Figma V13 115:3889, V16 115:4048). Client-safe.

/** "Signing you in": the lead, naming the address when the link carries it. */
export function openingLead(email: string | undefined): string {
  return email ? "Opening APILens for the address below." : "Opening APILens.";
}

/** "Switching account": who is signed out and who is signed in. */
export function switchingLead(current: string, linkEmail: string | undefined): string {
  return linkEmail
    ? `Signing ${current} out on this device and signing in as ${linkEmail}.`
    : `Signing ${current} out on this device and signing in with this link.`;
}
