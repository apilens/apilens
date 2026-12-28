// The invitation landing (#337) against the fake identity (e2e-fake/fake-identity.ts):
// `inv_globex` invites you@example.com (the fake user) to Globex, whose one project is
// `storefront`; `inv_other` invites another @example.com address; `inv_expired` has expired.
// Signed out, the invitee signs in on the invitation itself: `inv_new` needs only a name,
// `inv_older` a name and a code, `inv_globex` (an account) a code, `inv_restore` a code that
// restores the account, `inv_sso` single sign-on.
import { type Page, expect, test } from "@playwright/test";

const IDENTITY = process.env.FAKE_IDENTITY_URL ?? "http://localhost:18080";
const INVITE = "/invite/inv_globex";

const acceptButton = (page: Page) => page.getByRole("button", { name: "Accept invitation" });

/** Signs in through the fake handoff, asking to go to `next`. */
async function handoff(page: Page, next: string) {
  const res = await fetch(`${IDENTITY}/__fake/handoff`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ next }),
  });
  const { code } = (await res.json()) as { code: string };
  await page.goto(`/auth/callback?code=${code}`);
}

/** Signs in through the fake handoff and lands on `next`. */
async function signIn(page: Page, next: string) {
  await handoff(page, next);
  await page.waitForURL((url) => url.pathname === next);
}

/** After accepting: straight into the organization's project, with onboarding finished. */
async function finishAsInvited(page: Page) {
  await page.waitForURL((url) => url.pathname.startsWith("/project/storefront/"));

  // Onboarding is finished: its pages send the user to their project now.
  await page.goto("/onboarding/welcome");
  await page.waitForURL((url) => !url.pathname.startsWith("/onboarding/"));
}

const box = (page: Page) => page.getByRole("textbox", { name: "Verification code" });

test("new person, fresh link: a name and they are in, with no code", async ({ page }) => {
  await page.goto("/invite/inv_new");
  await expect(page.getByRole("heading", { name: "Join Globex on APILens" })).toBeVisible();
  await expect(page.getByText("Olive Owner invited you to join Globex as a Member.")).toBeVisible();
  await expect(page.getByTestId("invite-email")).toHaveText("y***@example.com");
  await expect(page.getByText("Expires in 7 days")).toBeVisible();
  await expect(page.getByLabel("Work email")).toHaveCount(0);

  await page.getByRole("button", { name: "Join Globex" }).click();
  await expect(page.getByText("Enter your first name.")).toBeVisible();
  await expect(page.getByLabel("First name")).toBeFocused();

  await page.getByLabel("First name").fill("Neel");
  await page.getByRole("button", { name: "Join Globex" }).click();
  await finishAsInvited(page);
});

test("new person, older link: a name, then the code sent to the invited address", async ({ page }) => {
  await page.goto("/invite/inv_older");
  await page.getByLabel("First name").fill("Neel");
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Check your email" })).toBeVisible();
  await expect(page.getByTestId("account-chip")).toContainText("y***@example.com");

  await box(page).fill("000000");
  await expect(page.getByRole("alert").filter({ hasText: "Wrong code." })).toBeVisible();
  await expect(box(page)).toHaveValue(""); // the boxes shake, then clear
  await box(page).fill(OTP);
  await finishAsInvited(page);
});

test("someone with an account always confirms with a code", async ({ page }) => {
  await page.goto(INVITE);
  await expect(page.getByText("You have an account. We’ll email a code to y***@example.com.")).toBeVisible();
  await expect(page.getByLabel("First name")).toHaveCount(0);
  await acceptButton(page).click();
  await expect(page.getByRole("heading", { name: "Welcome back" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Try another way" })).toHaveAttribute("href", `/sign-in?next=${encodeURIComponent(INVITE)}`);
  await box(page).fill(OTP);
  await finishAsInvited(page);
});

test("an account scheduled for deletion is restored with a code", async ({ page }) => {
  await page.goto("/invite/inv_restore");
  await expect(page.getByText("Your account is scheduled for deletion.")).toBeVisible();
  await page.getByRole("button", { name: "Restore account and join" }).click();
  await box(page).fill(OTP);
  await finishAsInvited(page);
});

test("enforced single sign-on is the only way in", async ({ page }) => {
  await page.goto("/invite/inv_sso");
  const sso = page.getByRole("link", { name: "Continue with SSO" });
  await expect(sso).toHaveAttribute("href", /\/api\/v1\/auth\/sso\/acme\/start\?.*next=%2Finvite%2Finv_sso/);
  await expect(page.getByRole("button", { name: /Accept|Join|Continue/ })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Continue with Google" })).toHaveCount(0);
});

test("signing in elsewhere still joins on the way back", async ({ page }) => {
  await handoff(page, INVITE);
  await finishAsInvited(page);
});

test("signed in as someone else: asks to sign in with the invited address", async ({ page }) => {
  await signIn(page, "/invite/inv_other");
  await expect(page.getByTestId("invite-email")).toHaveText("s***@example.com");
  await expect(page.getByText("It was sent to s***@example.com, but you’re signed in as you@example.com.")).toBeVisible();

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
  await page.getByLabel("First name").fill("Neel");
  await page.getByLabel("Work email").fill(address);
  await page.getByRole("button", { name: "Create account" }).click();
  await page.waitForURL((url) => url.pathname === "/verify");
  await page.getByRole("textbox", { name: "6-digit code" }).fill(OTP);
  await page.getByRole("button", { name: "Not now" }).click(); // the passkey offer
}

test("the code accepts the invitation: no second landing", async ({ page }) => {
  await page.goto(INVITE);
  await expect(page.getByRole("heading", { name: "Join Globex on APILens" })).toBeVisible();

  await codeIn(page, "you@example.com", INVITE);

  // Straight into Globex's project: the code already accepted it, so the landing doesn't render again.
  await page.waitForURL((url) => url.pathname.startsWith("/project/storefront/"));
  await expect(page.getByRole("heading", { name: "Join Globex on APILens" })).toHaveCount(0);
});

test("the code cannot accept an invitation addressed to someone else", async ({ page }) => {
  // inv_other invites a different @example.com address; the fake signs us in as you@example.com.
  await codeIn(page, "you@example.com", "/invite/inv_other");

  // Refused: the landing renders instead of the organization, and it says why.
  await page.waitForURL((url) => url.pathname === "/invite/inv_other");
  await expect(page.getByText("It was sent to s***@example.com, but you’re signed in as you@example.com.")).toBeVisible();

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
