// The invitation landing (#337) against the fake identity (e2e-fake/fake-identity.ts):
// `inv_globex` invites you@example.com (the fake user) to Globex, whose one project is
// `storefront`; `inv_other` invites another @example.com address; `inv_expired` has expired.
// Both ways in are covered: a new account (sign up) and a device that remembers an account
// (sign in). An invited user lands on Welcome, which offers the organization they just joined.
import { type Page, expect, test } from "@playwright/test";

const IDENTITY = process.env.FAKE_IDENTITY_URL ?? "http://localhost:18080";
const INVITE = "/invite/inv_globex";
const WELCOME = "Welcome to APILens";

/** Signs up through the redirect the page offers: the SSO domain's own button. */
async function ssoUp(page: Page) {
  await page.getByLabel("Work email").fill("ada@acme.example.com");
  await page.getByRole("link", { name: "Continue with Acme SSO" }).click();
  await page.getByRole("link", { name: "Sign in" }).click();
}

const accept = (page: Page) => page.getByRole("link", { name: "Accept invitation" });
const acceptButton = (page: Page) => page.getByRole("button", { name: "Accept invitation" });

/** Signs in through the fake handoff and lands on `next`. */
async function signIn(page: Page, next: string) {
  const res = await fetch(`${IDENTITY}/__fake/handoff`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ next }),
  });
  const { code } = (await res.json()) as { code: string };
  await page.goto(`/auth/callback?code=${code}`);
  await page.waitForURL((url) => url.pathname === next);
}

/** After accepting: Welcome, which offers the organization just joined, then its project. */
async function finishAsInvited(page: Page) {
  await page.waitForURL((url) => url.pathname === "/onboarding/welcome");
  await expect(page.getByRole("heading", { name: WELCOME })).toBeVisible();
  await page.getByRole("button", { name: "Continue to Globex" }).click();
  await page.waitForURL((url) => url.pathname.startsWith("/project/storefront/"));

  // Onboarding is finished: its pages send the user to their project now.
  await page.goto("/onboarding/welcome");
  await page.waitForURL((url) => !url.pathname.startsWith("/onboarding/"));
}

test("new account: invitation → sign up → accept → Welcome → the organization's project", async ({ page }) => {
  await page.goto(INVITE);
  await expect(page.getByRole("heading", { name: "Join Globex on APILens" })).toBeVisible();
  await expect(page.getByText("Olive Owner invited you to join Globex as a Member.")).toBeVisible();
  await expect(page.getByTestId("invite-email")).toHaveText("y***@example.com");
  await expect(page.getByText("Expires in 7 days")).toBeVisible();
  await expect(accept(page)).toHaveAttribute("href", `/sign-up?next=${encodeURIComponent(INVITE)}`);

  await accept(page).click();
  await page.waitForURL((url) => url.pathname === "/sign-up" && url.searchParams.get("next") === INVITE);
  await ssoUp(page);

  // Back on the invitation, signed in: accepting now joins.
  await page.waitForURL((url) => url.pathname === INVITE);
  await expect(page.getByText("Signed in as you@example.com")).toBeVisible();
  await acceptButton(page).click();
  await finishAsInvited(page);
});

test("remembered account: invitation → sign in → accept → Welcome → the organization's project", async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem("apilens.remembered-account", JSON.stringify({ email: "you@example.com", at: Date.now() }));
  });
  await page.goto(INVITE);
  await expect(accept(page)).toHaveAttribute("href", `/sign-in?next=${encodeURIComponent(INVITE)}`);
  await accept(page).click();
  await page.waitForURL((url) => url.pathname === "/sign-in" && url.searchParams.get("next") === INVITE);

  await signIn(page, INVITE);
  await acceptButton(page).click();
  await finishAsInvited(page);
});

test("signed in as someone else: asks to sign in with the invited address", async ({ page }) => {
  await signIn(page, "/invite/inv_other");
  await expect(page.getByTestId("invite-email")).toHaveText("s***@example.com");
  await acceptButton(page).click();
  await expect(page.getByRole("alert").filter({ hasText: "This invitation is for" })).toContainText("This invitation is for s***@example.com, but you’re signed in as you@example.com.");

  await page.getByRole("button", { name: "Sign in with s***@example.com" }).click();
  await page.waitForURL((url) => url.pathname === "/sign-in" && url.searchParams.get("next") === "/invite/inv_other");
});

test("expired and unknown invitations explain themselves", async ({ page }) => {
  await page.goto("/invite/inv_expired");
  await expect(page.getByRole("heading", { name: "Invitation expired" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Accept invitation" })).toHaveCount(0);

  await page.goto("/invite/nope");
  await expect(page.getByRole("heading", { name: "Invitation not found" })).toBeVisible();
});

// The emailed code accepts the invitation as part of verifying, so the landing is not shown twice
// (#337 follow-up). The guarantee that matters is the refusal below: identity's Accept requires a
// verified session whose address IS the invited one, so this shortcut cannot admit anyone that
// clicking Accept on the landing would not.
const OTP = process.env.FAKE_IDENTITY_OTP || "211226";

async function codeIn(page: Page, address: string, next: string) {
  await page.goto(`/sign-up?${new URLSearchParams({ next })}`);
  // Sign-up asks for the name before it will send a code.
  await page.getByLabel("First name").fill("Ada");
  await page.getByLabel("Last name").fill("Lovelace");
  await page.getByLabel("Work email").fill(address);
  await page.getByRole("button", { name: "Continue with email" }).click();
  await page.waitForURL((url) => url.pathname === "/verify");
  await page.getByRole("textbox", { name: "6-digit code" }).fill(OTP);
}

test("the code accepts the invitation: no second landing", async ({ page }) => {
  await page.goto(INVITE);
  await expect(page.getByRole("heading", { name: "Join Globex on APILens" })).toBeVisible();

  await codeIn(page, "you@example.com", INVITE);

  // Straight to Welcome — the invitation landing does not render a second time.
  await page.waitForURL((url) => url.pathname === "/onboarding/welcome");
  // The invitation landing does not render a second time; the code already accepted it.
  await expect(page.getByRole("heading", { name: "Join Globex on APILens" })).toHaveCount(0);

  // Joined: Globex is one of the organizations on offer, as a membership rather than an invitation.
  await expect(page.getByTestId("welcome-org").filter({ hasText: "Globex" })).toContainText("You’re already a member");
  await page.getByRole("button", { name: "Continue to Globex" }).click();
  await page.waitForURL((url) => url.pathname.startsWith("/project/storefront/"));
});

test("the code cannot accept an invitation addressed to someone else", async ({ page }) => {
  // inv_other invites a different @example.com address; the fake signs us in as you@example.com.
  await codeIn(page, "you@example.com", "/invite/inv_other");

  // Refused: the landing renders instead of the organization, and pressing Accept says why.
  await page.waitForURL((url) => url.pathname === "/invite/inv_other");
  await expect(page.getByText("Signed in as you@example.com")).toBeVisible();
  await acceptButton(page).click();
  await expect(page.getByRole("alert").filter({ hasText: "This invitation is for" })).toContainText(
    "This invitation is for s***@example.com, but you’re signed in as you@example.com.",
  );

  // And nothing was joined on the way through: Welcome offers it as an invitation, not a membership.
  await page.goto("/onboarding/welcome");
  await expect(page.getByTestId("welcome-org").filter({ hasText: "You’re already a member" })).toHaveCount(0);
});

test("the sign-up screen names the invited address, resolved from the token", async ({ page }) => {
  // inv_globex invites y***@example.com and inv_other s***@example.com. The screen looks the token
  // up on the server, so the address it shows tracks the token and nothing the URL could carry.
  for (const [token, masked, org] of [
    ["inv_globex", "y***@example.com", "Globex"],
    ["inv_other", "s***@example.com", "Globex"],
  ] as const) {
    await page.goto(`/sign-up?${new URLSearchParams({ next: `/invite/${token}` })}`);
    const lead = page.locator(".sx-p").first();
    await expect(lead).toContainText(`Joining ${org}`);
    await expect(lead).toContainText(masked);
  }

  // No invitation, no claim about one: the ordinary sign-up lead, naming no organization.
  await page.goto("/sign-up");
  const plain = page.locator(".sx-p").first();
  await expect(plain).not.toContainText("Joining");
  await expect(plain).not.toContainText("@");
});

test("a signed-in visitor is not shown the sign-in form again", async ({ page }) => {
  await signIn(page, "/onboarding/welcome");

  // No `next`: on to their own landing, not the form.
  await page.goto("/sign-in");
  await expect(page).not.toHaveURL(/\/sign-in/);
  await page.goto("/sign-up");
  await expect(page).not.toHaveURL(/\/sign-up/);

  // With a `next`: carried through, so an invitation link still works while signed in.
  await page.goto(`/sign-in?${new URLSearchParams({ next: INVITE })}`);
  await page.waitForURL((url) => url.pathname === INVITE);
  await expect(page.getByRole("heading", { name: "Join Globex on APILens" })).toBeVisible();
});
