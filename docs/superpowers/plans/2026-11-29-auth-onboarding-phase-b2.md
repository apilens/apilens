# Phase B2: the first-run experience Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A user who finishes onboarding lands in a real project and is walked from "no data" to "first request received" without leaving the Traffic page.

**Architecture:** Nothing new server-side except one call: creating the first project also mints its ingest key, which is what every screen below needs. The rest is UI on the existing reads — `ingestStatus` already answers "has this project ever received a request", so one gate (`hasData`) drives the first-run guide, the empty product pages, the top bar's "Connect API" button and the Quick start badge. The guide reuses `SdkSetup`'s framework/install/snippet cards rather than growing a second copy of them.

**Tech Stack:** Go 1.27 + huma v2, Next.js 16 / React 19 Server Components, Playwright (`e2e/` real stack, `e2e-fake/` mocked), vitest.

**Spec:** `docs/superpowers/specs/2026-11-24-auth-onboarding-design.md` (items 12, 17-complete, 18-22, 25-26)

**Scope note:** spec item 24, the **demo project**, is deliberately *not* in this plan. It needs a shared read-only project, a background traffic generator and a cross-project banner — an independent subsystem, and the spec marks it "last in Phase B, cuttable". It gets its own plan. Everywhere this plan would link to it ("Explore a full demo project →", "See it with demo data") the link is rendered only when `demoProject` is configured, which it is not by default, so B2 ships whole without it.

## Global Constraints

- The ways in are an emailed code, a passkey and organization SSO. No Google, GitHub or password anywhere (settled in the commits before this plan).
- `OnboardingState` is `{step: "welcome" | "done"}`. No new onboarding state, no new onboarding route.
- First project, from spec item 17: name `my-api`, slug `my-api`, environments `["production"]` — the existing `FIRST_PROJECT` in `src/lib/welcome.ts`.
- Project addresses are unique per *deployment*, not per organization, so a taken slug retries with the API's suggestion. `createOrganization` already does this; do not re-derive it.
- A failed first-run write never fails the sign-up: the user still lands somewhere real.
- Ingest keys are shown once. A key value never reaches a log, an error message or a URL.
- Code comments stay few and short (project rule).

## Review Focus

The input classes the spec implies but does not name. Each has its test in the task that owns the code.

1. **A project that received data once and then went quiet.** `ingestStatus.received` is true but `count_1h` is 0. The guide must stay gone — a user who already integrated must not be shown "Send your first request" again after a quiet weekend. (Task 2)
2. **The ingest-status read fails** (API down, 500). The guide must not appear on a project that *does* have data, so an unknown answer is treated as "has data" and the page renders normally. (Task 2)
3. **A member without permission to create API keys** reaches the guide. The snippet has no key to fill in; the guide must show the step and say who can mint one, not render `undefined` into a copyable command. (Task 3)
4. **The first request arrives while the user is looking at another tab.** The chip polls; it must stop polling once it has flipped, and must not keep polling a project that already had data on load. (Task 4)
5. **A user dismisses the passkey offer, then signs in on a second device.** Dismissal is per-device (it answers "this device has no passkey"), so the offer appears again there — but never twice on the same device. (Task 8)

---

## File Structure

**Created**
- `apps/ui/src/lib/first-run.ts` — the `hasData` gate and the Quick start item list, both pure and unit-testable.
- `apps/ui/src/components/first-run/guide.tsx` + `guide.css` — the first-run guide: header, numbered steps, listening chip, "What you'll see" preview.
- `apps/ui/src/components/first-run/listening.tsx` — the client-side chip that polls for the first request.
- `apps/ui/src/components/first-run/empty-state.tsx` — the one empty-state block the four product pages share.
- `apps/ui/src/components/shell/quick-start.tsx` + the popover's styles in `shell.css` — item 20.
- `apps/ui/e2e-fake/first-run.spec.ts` — the guide, the chip and the empty states against the fake identity.

**Modified**
- `apps/ui/src/app/(auth)/onboarding/welcome/actions.ts` — mint the ingest key with the first project.
- `apps/ui/src/lib/create-scope.ts` — `createProjectIn` gains the key mint, so both create paths get one.
- `apps/ui/src/app/project/[project]/traffic/page.tsx` — the guide replaces the normal view while the project has no data.
- `apps/ui/src/app/project/[project]/{consumers,explore,performance,errors}/page.tsx` — empty states.
- `apps/ui/src/components/shell/top-bar.tsx` — "Connect API" button and the Quick start popover.
- `apps/ui/src/components/app-shell.tsx` — passes `hasData` down to the top bar.
- `apps/ui/e2e/access-settings.spec.ts` — un-quarantined and rewritten.
- `apps/ui/e2e/onboarding.spec.ts` — real-stack invitation-email coverage.
- `docs/architecture/identity.md`, `apps/docs/self-host/first-admin.mdx` — item 26.

---

### Task 1: The first project is created with an ingest key

Spec item 17's missing half. Everything downstream needs a key to put in the snippet, and `e2e/access-settings.spec.ts` is quarantined for want of one.

**Files:**
- Modify: `apps/ui/src/lib/create-scope.ts`
- Modify: `apps/ui/src/app/(auth)/onboarding/welcome/actions.ts:115-130`
- Create (test): `apps/ui/src/lib/create-scope.test.ts` — the module has none today

**Interfaces:**
- Consumes: `identity().createApiKey(projectSlug, body: CreateApiKeyRequest, o): Promise<CreatedApiKey>`; `ApiKeyScope = "ingest" | "read" | "apps:create"`.
- Produces: `createProjectIn(org, name, slug, environments)` resolves to `{ ok: true; slug: string; ingestKey?: string }` — `ingestKey` absent when the mint failed or the caller may not create keys.

- [ ] **Step 1: Write the failing tests** in `create-scope.test.ts`

```ts
it("mints an ingest key named for the project and returns it once", async () => {
  // createApiKey called with { name: "Default ingest key", scopes: ["ingest"] }
  await expect(createProjectIn("acme", "my-api", "my-api", ["production"]))
    .resolves.toMatchObject({ ok: true, slug: "my-api", ingestKey: "ak_test" });
});

it("a project whose key mint fails is still a created project", async () => {
  // createApiKey rejects with a 403
  const r = await createProjectIn("acme", "my-api", "my-api", ["production"]);
  expect(r).toMatchObject({ ok: true, slug: "my-api" });
  expect("ingestKey" in r && r.ingestKey).toBeFalsy();
});
```

- [ ] **Step 2: Run them and watch them fail**

Run: `pnpm vitest run src/lib/create-scope.test.ts`
Expected: FAIL — `ingestKey` is undefined in the first test.

- [ ] **Step 3: Mint the key in `createProjectIn`** after the project create succeeds, with `{ name: "Default ingest key", scopes: ["ingest"] }`. A rejected mint is caught and logged, never rethrown: the project exists either way.

- [ ] **Step 4: Run them and watch them pass**

- [ ] **Step 5: Commit** — `feat(web): the first project is created with its ingest key`

---

### Task 2: The `hasData` gate

One answer to "does this project have data yet", used by four pages, the top bar and the Quick start badge. Review Focus 1 and 2 live here.

**Files:**
- Create: `apps/ui/src/lib/first-run.ts`
- Test: `apps/ui/src/lib/first-run.test.ts`

**Interfaces:**
- Consumes: `IngestStatus { received: boolean; first_at: string | null; last_at: string | null; count_1h: number }`.
- Produces: `hasData(status: IngestStatus | null): boolean`.

- [ ] **Step 1: Write the failing test**

```ts
it("a project that received data once has data, however quiet it is now", () => {
  expect(hasData({ received: true, first_at: "2026-01-01T00:00:00Z", last_at: "2026-01-01T00:00:00Z", count_1h: 0 })).toBe(true);
});

it("a project that never received anything has none", () => {
  expect(hasData({ received: false, first_at: null, last_at: null, count_1h: 0 })).toBe(false);
});

// An unreadable status must not put the guide in front of someone who already integrated.
it("an unknown status counts as having data", () => {
  expect(hasData(null)).toBe(true);
});
```

- [ ] **Step 2: Run it and watch it fail**

Run: `pnpm vitest run src/lib/first-run.test.ts`
Expected: FAIL with "hasData is not a function".

- [ ] **Step 3: Implement `hasData(status: IngestStatus | null): boolean`** in `src/lib/first-run.ts`.

- [ ] **Step 4: Run it and watch it pass**

- [ ] **Step 5: Commit** — `feat(web): one gate for "this project has no data yet"`

---

### Task 3: The first-run guide on Traffic

Spec item 18, the left column. Review Focus 3 lives here.

**Files:**
- Create: `apps/ui/src/components/first-run/guide.tsx`, `guide.css`
- Modify: `apps/ui/src/app/project/[project]/traffic/page.tsx`
- Test: `apps/ui/e2e-fake/first-run.spec.ts`

**Interfaces:**
- Consumes: `hasData` (Task 2); `setupSnippets(language, project, ingestUrl)` and `SDK_LANGUAGES` from `src/lib/sdk-setup.ts`.
- Produces: `<FirstRunGuide project={slug} projectName={name} ingestKey={string | null} ingestUrl={string} />`.

Copy is fixed by the spec and must be used verbatim: header **"Send your first request to {project}"**; the four numbered steps **framework**, **install command**, **middleware snippet**, **restart + curl**; the help block **"Nothing after 2 minutes?"**; the preview column titled **"What you'll see"** and labelled **Example data**.

- [ ] **Step 1: Write the failing spec** in `e2e-fake/first-run.spec.ts`

```ts
test("a project with no data opens the guide, not the empty dashboard", async ({ page }) => {
  await signInTo(page, "/project/acme/traffic");            // fake project with no ingest
  await expect(page.getByRole("heading", { level: 1, name: "Send your first request to Acme API" })).toBeVisible();
  await expect(page.getByText("Listening for requests…")).toBeVisible();
  await expect(page.getByText("Example data")).toBeVisible();
  await expect(page.locator(".tr-kpis")).toHaveCount(0);     // the real KPI strip stays away
});

test("a project with data opens the dashboard, not the guide", async ({ page }) => {
  await signInTo(page, "/project/acme-live/traffic");
  await expect(page.locator(".tr-kpis")).toBeVisible();
  await expect(page.getByText("Listening for requests…")).toHaveCount(0);
});

// Review Focus 3.
test("a member who cannot mint keys sees the step and who to ask, not an empty command", async ({ page }) => {
  await signInTo(page, "/project/acme/traffic", { role: "member" });
  await expect(page.getByText("Ask an admin for an ingest key")).toBeVisible();
  await expect(page.getByText("undefined")).toHaveCount(0);
});
```

- [ ] **Step 2: Run them and watch them fail**

Run: `pnpm exec playwright test -c playwright.fake.config.ts e2e-fake/first-run`
Expected: FAIL — the heading does not exist.

- [ ] **Step 3: Build `FirstRunGuide`**, reusing `setupSnippets` for steps 2 and 3 rather than writing new snippet text. The key is masked with a reveal, as on `SdkSetup`. With `ingestKey === null` the snippet step renders "Ask an admin for an ingest key" in place of the copyable command.

- [ ] **Step 4: Gate the Traffic page on it** — when `hasData(ingest)` is false, render `<FirstRunGuide>` instead of `<TrafficView>`; the shell, rail and menu stay. The existing `?setup=later` `SetupReminder` is deleted: the guide replaces it.

- [ ] **Step 5: Run them and watch them pass**

- [ ] **Step 6: Commit** — `feat(web): the first-run guide on Traffic`

---

### Task 4: The listening chip turns green on the first request

Spec item 18's second half. Review Focus 4 lives here.

**Files:**
- Create: `apps/ui/src/components/first-run/listening.tsx`
- Test: `apps/ui/e2e-fake/first-run.spec.ts`

**Interfaces:**
- Consumes: `identity().ingestStatus(project, o)` through a route handler; `hasData` (Task 2).
- Produces: `<Listening project={slug} onArrived={() => void} />`.

- [ ] **Step 1: Write the failing spec**

```ts
test("the first request flips the chip and offers the dashboard, without redirecting", async ({ page }) => {
  await signInTo(page, "/project/acme/traffic");
  await expect(page.getByText("Listening for requests…")).toBeVisible();
  await sendFakeRequest("acme", { method: "GET", path: "/orders", status: 200, ms: 42 });
  await expect(page.getByText("GET /orders")).toBeVisible();
  await expect(page.getByRole("button", { name: "Open your dashboard" })).toBeVisible();
  expect(new URL(page.url()).pathname).toBe("/project/acme/traffic");   // no automatic redirect
});

// Review Focus 4.
test("polling stops once the request has arrived", async ({ page }) => {
  const calls = await countIngestStatusCalls(page);
  await signInTo(page, "/project/acme/traffic");
  await sendFakeRequest("acme", { method: "GET", path: "/orders", status: 200, ms: 42 });
  await expect(page.getByRole("button", { name: "Open your dashboard" })).toBeVisible();
  const after = calls.total();
  await page.waitForTimeout(6000);
  expect(calls.total()).toBe(after);
});
```

- [ ] **Step 2: Run them and watch them fail**

- [ ] **Step 3: Implement `Listening`** — poll every 3s while mounted and not yet arrived; clear the interval on arrival and on unmount. It is not mounted at all when the page loaded with data, so a live project never polls.

- [ ] **Step 4: Run them and watch them pass**

- [ ] **Step 5: Commit** — `feat(web): the listening chip shows the first request as it lands`

---

### Task 5: Empty product pages

Spec item 19.

**Files:**
- Create: `apps/ui/src/components/first-run/empty-state.tsx`
- Modify: `apps/ui/src/app/project/[project]/{consumers,explore,performance,errors}/page.tsx`
- Test: `apps/ui/e2e-fake/first-run.spec.ts`

**Interfaces:**
- Consumes: `hasData` (Task 2).
- Produces: `<ConnectEmptyState page="consumers" | "explore" | "performance" project={slug} />`.

**Endpoints has no page of its own.** The spec lists it, but endpoints are a table on Traffic (`/project/[project]/endpoints/[method]/[path]` is one endpoint's detail, not a list), and the first-run guide already replaces the whole Traffic view while there is no data. No separate empty state is needed, and adding a page for one would contradict item 18.

Errors is the exception the spec calls out: it distinguishes **"No requests yet"** (no data at all) from **"No errors yet"** (data, no errors), so it takes `hasData` as well as its own count.

- [ ] **Step 1: Write the failing spec**

```ts
for (const [path, sentence] of [
  ["consumers", "Your consumers appear here once APILens sees traffic."],
  ["explore", "Explore your requests here once APILens sees traffic."],
  ["performance", "Latency and throughput appear here once APILens sees traffic."],
] as const) {
  test(`${path} with no data offers the guide`, async ({ page }) => {
    await signInTo(page, `/project/acme/${path}`);
    await expect(page.getByText(sentence)).toBeVisible();
    await expect(page.getByRole("link", { name: "Connect your API" })).toBeVisible();
  });
}

test("Errors tells no data apart from no errors", async ({ page }) => {
  await signInTo(page, "/project/acme/errors");
  await expect(page.getByText("No requests yet")).toBeVisible();
  await signInTo(page, "/project/acme-live/errors");
  await expect(page.getByText("No errors yet")).toBeVisible();
});
```

- [ ] **Step 2: Run them and watch them fail**

- [ ] **Step 3: Implement `ConnectEmptyState`** — one sentence, a "Connect your API" link to the project's Traffic page, and the demo link only when `demoProject` is configured (see the scope note). Wire it into the four pages.

- [ ] **Step 4: Run them and watch them pass**

- [ ] **Step 5: Commit** — `feat(web): empty product pages lead to the guide`

---

### Task 6: "Connect API" in the top bar

Spec item 21.

**Files:**
- Modify: `apps/ui/src/components/shell/top-bar.tsx`, `apps/ui/src/components/app-shell.tsx`, `shell.css`
- Test: `apps/ui/e2e-fake/first-run.spec.ts`

**Interfaces:**
- Consumes: `hasData` (Task 2), resolved in `AppShell` and passed as `hasData: boolean`.
- Produces: `TopBar` gains `hasData?: boolean`.

- [ ] **Step 1: Write the failing spec**

```ts
test("the top bar offers Connect API only while the project has no data", async ({ page }) => {
  await signInTo(page, "/project/acme/endpoints");
  await expect(page.getByRole("link", { name: "Connect API" })).toBeVisible();
  await signInTo(page, "/project/acme-live/endpoints");
  await expect(page.getByRole("link", { name: "Connect API" })).toHaveCount(0);
});
```

- [ ] **Step 2: Run it and watch it fail**

- [ ] **Step 3: Add the button** to `.tb-right`, before the search box, linking to the project's Traffic page.

- [ ] **Step 4: Run it and watch it pass**

- [ ] **Step 5: Commit** — `feat(web): Connect API in the top bar until data arrives`

---

### Task 7: The Quick start popover

Spec item 20: five skippable items with an "N left" badge, each opening the right page.

**Files:**
- Create: `apps/ui/src/components/shell/quick-start.tsx`
- Modify: `apps/ui/src/lib/first-run.ts` (the item list), `top-bar.tsx`, `shell.css`
- Test: `apps/ui/src/lib/first-run.test.ts`, `apps/ui/e2e-fake/first-run.spec.ts`

**Interfaces:**
- Produces: `QUICK_START: readonly { id: string; label: string; href: (project: string) => string }[]` with exactly these five ids, in this order: `first-request`, `consumers`, `redaction`, `invite`, `passkey`. Labels from the spec: "Send your first request", "Identify your consumers", "Hide sensitive fields", "Invite a teammate", "Add a passkey".
- Produces: `quickStartLeft(done: string[]): number`.

Done-ness is per user per project in `localStorage` under `apilens.quick-start.<project>`; `first-request` is also satisfied by `hasData`, so it never shows outstanding on a project with data.

- [ ] **Step 1: Write the failing unit test**

```ts
it("counts only the items still outstanding", () => {
  expect(quickStartLeft([])).toBe(5);
  expect(quickStartLeft(["first-request", "invite"])).toBe(3);
  expect(quickStartLeft(QUICK_START.map((i) => i.id))).toBe(0);
});
```

- [ ] **Step 2: Run it and watch it fail**

- [ ] **Step 3: Implement `QUICK_START` and `quickStartLeft`**, then the popover: a `.tb-right` button showing "N left", the five items, each skippable, and nothing at all once the count is 0.

- [ ] **Step 4: Write and run the browser spec** — opening the popover, skipping an item drops the badge by one, and the badge is gone at zero. Expected: PASS.

- [ ] **Step 5: Commit** — `feat(web): the Quick start popover`

---

### Task 8: The passkey offer after a first sign-in

Spec item 22. Review Focus 5 lives here.

**Files:**
- Create: `apps/ui/src/components/first-run/passkey-offer.tsx`
- Modify: `apps/ui/src/components/app-shell.tsx`
- Test: `apps/ui/e2e-fake/first-run.spec.ts`

**Interfaces:**
- Consumes: `passkeysSupported()` and `signInWithPasskey` from `src/lib/auth/passkeys`.
- Produces: `<PasskeyOffer />`, which renders nothing when passkeys are unsupported or the device has dismissed it.

- [ ] **Step 1: Write the failing spec**

```ts
test("the offer appears once after a first sign-in and never again on this device", async ({ page }) => {
  await signInTo(page, "/project/acme/traffic");
  await expect(page.getByText("Sign in faster next time")).toBeVisible();
  await page.getByRole("button", { name: "Not now" }).click();
  await page.reload();
  await expect(page.getByText("Sign in faster next time")).toHaveCount(0);
});

// Review Focus 5: dismissal answers "this device", so a second device asks again.
test("a second device is offered it again", async ({ browser }) => {
  const other = await browser.newContext();
  const page = await other.newPage();
  await signInTo(page, "/project/acme/traffic");
  await expect(page.getByText("Sign in faster next time")).toBeVisible();
  await other.close();
});
```

- [ ] **Step 2: Run them and watch them fail**

- [ ] **Step 3: Implement `PasskeyOffer`**, dismissal stored in `localStorage` under `apilens.passkey-offer-dismissed`, wrapped in try/catch so a blocked store renders the offer rather than throwing.

- [ ] **Step 4: Run them and watch them pass**

- [ ] **Step 5: Commit** — `feat(web): offer a passkey after the first sign-in`

---

### Task 9: An organization with no projects

Spec item 12.

**Files:**
- Modify: `apps/ui/src/app/org/[org]/page.tsx`
- Test: `apps/ui/e2e-fake/first-run.spec.ts`

- [ ] **Step 1: Write the failing spec**

```ts
test("an organization with no projects offers to create the first", async ({ page }) => {
  await signInTo(page, "/org/empty-org");
  await expect(page.getByText("Create your first project")).toBeVisible();
  await page.getByRole("link", { name: "Create your first project" }).click();
  await page.waitForURL((u) => u.pathname === "/org/empty-org/projects/new");
});
```

- [ ] **Step 2: Run it and watch it fail**

- [ ] **Step 3: Render the empty state** when the organization's project list is empty. This is the state `createOrganization` already lands a user on when the first project fails, so it must link to the real create page.

- [ ] **Step 4: Run it and watch it pass**

- [ ] **Step 5: Commit** — `feat(web): an organization with no projects offers to create one`

---

### Task 10: The two tests B1 deferred

Spec item 25. Both need the real stack (`APILENS_E2E_UI_URL`, `APILENS_E2E_MAILPIT_URL`, `APILENS_E2E_EDGE_URL`).

**Files:**
- Modify: `apps/ui/e2e/access-settings.spec.ts` (drop the `test.skip` at line 112), `apps/ui/e2e/onboarding.spec.ts`

- [ ] **Step 1: Rewrite `access-settings.spec.ts`'s setup** to take its ingest key from Task 1's mint — the key the first project is created with — instead of the deleted install screen, and to use `FIRST_PROJECT`'s `my-api` rather than a named project onboarding no longer makes. Delete the `test.skip` line.

- [ ] **Step 2: Run it against the stack**

Run: `pnpm exec playwright test e2e/access-settings`
Expected: PASS, no skips.

- [ ] **Step 3: Add invitation-email coverage** to `e2e/onboarding.spec.ts`: an admin invites an address, the invitation email arrives in Mailpit, its link signs the invitee in, and they land in the inviting organization. Nothing holds this today.

- [ ] **Step 4: Run it against the stack**

Run: `pnpm exec playwright test e2e/onboarding`
Expected: PASS.

- [ ] **Step 5: Commit** — `test: un-quarantine access settings and cover the invitation email`

---

### Task 11: Docs

Spec item 26.

**Files:**
- Modify: `docs/architecture/identity.md`, `apps/docs/self-host/first-admin.mdx`

- [ ] **Step 1: Update `identity.md`** — the ways in are an emailed code, a passkey and organization SSO; the Google/GitHub section and the `identity.oauth.*` keys are gone; the first project is created with its ingest key.

- [ ] **Step 2: Update `first-admin.mdx`** — the first admin signs up with an emailed code, lands on Welcome, and is walked through the first-run guide. Remove any step naming a social provider.

- [ ] **Step 3: Check no doc still names a removed knob**

Run: `rg -n 'identity\.oauth|Sign in with (Google|GitHub)' docs apps/docs`
Expected: no matches.

- [ ] **Step 4: Commit** — `docs: the ways in, and the first-run guide`

---

## Self-review

**Spec coverage.** Item 12 → Task 9. Item 17's missing half → Task 1. Item 18 → Tasks 3 and 4. Item 19 → Task 5 (minus its Endpoints page, which does not exist — see that task). Item 20 → Task 7. Item 21 → Task 6. Item 22 → Task 8. Item 25 → Task 10 plus each task's own spec. Item 26 → Task 11. **Item 24 (demo project) has no task here, deliberately** — see the scope note; it needs its own plan, and nothing in B2 depends on it.

**Type consistency.** `hasData(status)` is defined in Task 2 and used by Tasks 3, 5, 6, 7. `createProjectIn` gains `ingestKey?: string` in Task 1 and is read by Tasks 3 and 10. `QUICK_START`'s five ids are fixed in Task 7 and used nowhere else.

**Proportion.** Eleven tasks against nine spec items plus two deferred tests. No task carries a function body the signature and tests already determine.
