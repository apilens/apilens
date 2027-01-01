# APILens pricing and billing plan

Dec 1, 2026 · Draft, not yet approved

> **2026-12-09:** the AI module was removed to be redesigned from scratch, so the LLM-call meter below has nothing to count. Revisit it with the new AI design.

APILens Cloud bills per **captured request** (a request stored with its bodies, headers and spans) and per **LLM call**, while metrics stay unlimited and unsampled on every plan. Four plans differ only in volume, retention, support and hosting: Free $0 (1M captures), Team $29 (5M), Business $149 (25M), and Enterprise on contract; annual saves 17%. At a limit, capture narrows to metrics and errors instead of billing a surprise or breaking the app, and customers control the bill with sampling and a monthly budget. Self-hosting stays free and unlimited.

## What a request costs us

A captured request costs about 650 bytes of compressed ClickHouse storage, so 1 million requests is about 0.65 GB. Storage is not the cost driver; query compute, ingest CPU and support are. Measured on the sandbox server (172.16.12.186, Mira AI traffic) on 1 Dec 2026:

| Table | Rows | Compressed | Bytes per row |
| --- | --- | --- | --- |
| api_spans | 2,918,345 | 251.6 MiB | 90 |
| api_requests (bodies included) | 523,311 | 68.0 MiB | 136 |
| app_instance_resources | 17,496 | 5.7 MiB | 340 |
| api_requests_1m (rollup) | 39,436 | 2.5 MiB | 66 |
| api_request_fields (catalog) | 2,622 | 0.04 MiB | 15 |

Inside api_requests, request_payload is the largest column (29.8 MiB of 68), then trace_id and span_id. Each request carries about 5.6 spans, so spans are 3.7× the request row itself.

- Rollups (api_requests_1m, _1h) are tiny: keeping metrics for every request, even sampled-out ones, costs almost nothing. That is why metrics can stay free and unsampled.
- Mira's bodies are small JSON. A customer sending 100 KB payloads would be 100× costlier per request, so bodies need a fair-use bound (Plans, Quotas).
- To confirm before launch: the same numbers on one high-volume customer, and ClickHouse CPU per million requests ingested and queried.

## Market

API-focused tools bill per request or event, entry plans cost $9 to $29 a month, and the better-liked ones stop capturing at a limit instead of sending a surprise bill. Pricing pages checked on 1 Dec 2026.

| Product | Billing unit | Free tier | Paid plans (per month) | Overage | At the limit |
| --- | --- | --- | --- | --- | --- |
| [Apitally](https://apitally.io/pricing) | Request logs, logs and spans; metrics unlimited | None (14-day trial) | $9 (1M logs) · $29 (5M) · $119 (25M) | $2 per 1M request logs, opt-in | Logs stop, metrics keep flowing |
| [Moesif](https://moesif.com/price) | Events (API calls) | 14-day trial, then Free | About $1.40 per 10k events committed | Pay as you go at tier rate | Billed, with alerts |
| [Treblle](https://treblle.com/pricing) | Requests plus requests per minute | Yes, limits not stated | Core $233 billed yearly (5M) | Not stated | Not stated |
| [Sentry](https://sentry.io/pricing/) | Errors, spans, logs GB | 5k errors, 5M spans, 1 user | Team $26/$29 · Business $80/$89 (annual/monthly) | $0.00015 to $0.00036 per error; $0.50 per log GB | Dropped and not billed past the budget; spike protection |
| [Honeycomb](https://www.honeycomb.io/pricing) | Events (each span is one) | 20M events | Pro from $150 (750M) | None; upgrade | Burst days forgiven; then 1-in-10 kept |
| [PostHog](https://posthog.com/pricing) | Per product (events, exceptions, AI events) | 1M events, 100k AI events | $0 base, pay as you go | $0.00005 per event; $0.00035 per AI event | Customer's dollar limit; ingest stops |
| [Datadog](https://www.datadoghq.com/pricing/) | APM hosts plus GB and indexed events | Infra only | APM host $31 annual / $36 | $0.10 per GB ingested; $1.06 to $2.50 per 1M indexed | Billed at on-demand rate (+50%) |
| [New Relic](https://newrelic.com/pricing) | GB ingested plus full users | 100 GB, 1 full user | Users $10 to $349 | $0.40 to $0.60 per GB | Free plan: ingest and UI stop |
| [Axiom](https://axiom.co/pricing) | GB loaded, query, storage | 500 GB loaded | $25 platform fee | $0.06 to $0.12 per GB | Spend limit pauses usage |
| [SigNoz Cloud](https://signoz.io/pricing/) | GB by retention, metric samples | Free start | Teams $49 (includes $49 usage) | $0.30 per GB (15 days) to $1.40 (1 year) | Ingest limits per key |

What we take from it:

- Our closest model is Apitally: metrics never stop, quotas only on captured logs. It matches our "metrics never sampled" rule and costs us little.
- Errors and LLM calls get their own treatment, as Sentry and PostHog do; errors must keep capturing at the cap.
- Bill shock is the complaint to avoid: alerts at 80% and 100%, a customer budget, and burst forgiveness (Honeycomb forgives up to 3 burst days a month).
- Annual discounts cluster at 10 to 17%.
- Sentry, SigNoz and PostHog all pair a free self-hosted edition with a paid cloud.

## Plans

Four plans that differ only in volume, retention, support and hosting. Every feature, including SSO, SCIM and the audit log, is on every plan: ADR 0002 rules out feature gates ("the business model is hosting and support, not license gates"). Seats, projects and apps are unlimited everywhere.

| | Free | Team | Business | Enterprise |
| --- | --- | --- | --- | --- |
| Monthly price | $0 | $29 | $149 | Custom, annual only, from about $12,000 a year |
| Annual price (per month) | $0 | $24 (17% off) | $124 (17% off) | Contract |
| Captured requests a month | 1M | 5M | 25M | Committed volume |
| LLM calls a month | 10k | 100k | 1M | Committed volume |
| Metrics (base records) | Unlimited | Unlimited | Unlimited | Unlimited |
| Retention: captures and bodies | 7 days | 30 days | 90 days | Up to 1 year |
| Retention: metrics (1-minute / 1-hour rollups) | 30 days / 13 months | 30 days / 13 months | 30 days / 13 months | Custom |
| Overage, captured requests | None (hard cap) | $2 per 1M | $1.50 per 1M | Contract rate |
| Overage, LLM calls | None | $0.25 per 1k | $0.20 per 1k | Contract rate |
| Default monthly budget for overage | $0 | $29 (changeable, 0 to unlimited) | $149 (changeable) | Contract |
| Support | Community | Email, 2 business days | Priority, 1 business day, 99.9% uptime SLA | Named contact, contract SLA, onboarding |
| Billing | Card | Card | Card or invoice | Invoice (USD or INR), PO, security review |
| Hosting | Shared cloud | Shared cloud | Shared cloud | Shared, dedicated or self-hosted with support |

Why these numbers:

- $29 and $149 sit inside the market band (Apitally $29 and $119, Sentry $26 and $80, Honeycomb $150), with more volume per dollar than Apitally because our storage cost is about 0.65 GB per million captures.
- Free is generous (1M captures, Apitally has no free plan) because self-hosting is free anyway; the cloud Free plan exists to start people on the cloud, and its hard cap means it never bills.
- Overage at $2 and $1.50 per million matches Apitally and is still over 100× our storage cost, so a customer never loses by growing.
- Retention is the main reason to move up a plan; it needs per-tenant retention, which we do not have yet (see Build plan).
- Pricing in INR for India, and any purchasing-power discount, is an open question.

## Metering

We bill **captured requests** (a request stored with its detail: headers, bodies, spans, error log) and **LLM calls**. Metrics are unlimited: the base record the SDK sends for a sampled-out request is never billed. The count comes from ClickHouse, a Postgres ledger is the record of truth, and Stripe receives one cumulative number per org per hour.

**What counts**

| Signal | Meter | Why |
| --- | --- | --- |
| SDK request stored with detail (`sampled = true`) | 1 captured request | The thing customers search, open and keep; Apitally bills the same unit ("request logs") |
| SDK base record (`sampled = false`) | free, unlimited (fair use: 50× the plan's captures) | Keeps every dashboard and alert exact; rollups count every row |
| Error (5xx or handler exception) | 1 captured request, and keeps capturing past any cap (up to 100k a month free) | Errors are never sampled, so the promise must hold exactly when the cap is hit |
| OTLP server span from a non-APILens SDK | 1 captured request | Same value to the customer; confirm how OTLP spans map to rows |
| LLM call (`/v1/llm-calls`) | 1 LLM call (own meter) | Never sampled, carries prompts and tokens; PostHog prices AI events about 7× a plain event |
| Body and span bytes | fair use: 20 GB per 1M captured requests, then $0.10 per GB | Only a customer with very large payloads ever sees it (the SDK caps a body at 64 KB) |
| Heartbeats, metadata, deploys, resources | free | Tiny; charging for liveness punishes good behaviour |
| Rejected (429, 403, invalid) and deduplicated batches | free | Never stored |

A **dependency summary** (ADR 0012: what a request called, with counts and durations) is not a signal of its own. It is a set of columns on the request record, sent on every record including the free base record, and counts 0 extra events on either meter. Spans are metered as they already are: they are part of a captured request's detail, and their bytes fall under the body and span bytes line above.

Sampling now lowers the bill for real: a customer who samples 10% of successful requests pays for 10% of them plus every error, and still sees exact counts, latency and error rates.

**How it is counted**

1. Real time (caps, the usage page): the existing Valkey counters in `internal/ingest/usage.go`, extended with captured and LLM counts per project and day. Fast, approximate, 31-day TTL, never used for invoices.
2. Record of truth: an hourly River job reads the ClickHouse rollups (adding `captured` and `detail_bytes` to `api_requests_1h`, and `api_llm_1h`) per project and hour, joins project to org in Postgres, and upserts `usage_hours(org, project, hour, captured, base, llm_calls, detail_bytes)`. It recomputes the last 36 days on each run, so replays and late rows are idempotent.
3. To Stripe: one meter event per org, meter and hour carrying the period's cumulative billable total (meter aggregation "Last", `identifier` = `org:meter:period:hour`). A resend is harmless and late usage is just a larger next total.
4. Daily reconciliation: compare the ledger with Stripe's meter event summaries per customer; alert on drift over 0.1%, and on Stripe's `billing.meter.error_report_triggered`.

**Time rules**

- The billing period follows the subscription anchor in UTC (`billing_cycle_anchor`); Free orgs anchor on the org's creation date. Quota windows use the same anchor, so the in-app meter and the invoice agree.
- Rows that arrive after their period closed (an SDK retrying for up to 5 minutes, a replay, a skewed clock) count in the open period and never reopen a closed invoice.
- The invoice finalises 24 hours after period end (Stripe allows 1 to 72 hours), and only after the ledger's watermark has passed period end. A closed period is corrected only by a credit note: Stripe can cancel meter events only within 24 hours.
- The hour comes from the ingest receive time when the SDK timestamp is more than 5 minutes ahead or older than 24 hours (Stripe rejects events over 35 days old or 5 minutes ahead).
- Never change a metered price mid-period: Stripe drops usage reported during the grace period on a mid-cycle price change. Price changes land at the period boundary.

## Quotas

A cap never breaks the customer's app and never stops metrics: when an org runs out, we keep the base record of every request and every error, and stop storing detail for the rest. Billing caps never answer 429.

**At the cap, step by step**

1. Ingest checks the org's state in Valkey (allowance left, budget left) on each batch, as it already does for project quotas.
2. Over the cap, ingest still answers 202 but stores successful requests as base records only (detail stripped), and adds `X-APILens-Capture: limited` with the reason (`plan_limit`, `budget`, `restricted`).
3. On the next heartbeat, the remote policy tells the SDK to stop sending detail for successful requests (sample rate 0, errors kept), so we stop paying the bandwidth too. Policies already only narrow capture.
4. Errors keep full capture: free up to 100k a month past the cap, then base records too.
5. The usage page and a banner say what is limited, since when, and the two ways out (raise the budget, upgrade).

Why not 429: the Python SDK retries 429 with backoff for up to 300 seconds and then drops the batch, base records included. Answering 429 for billing would lose metrics and start retry storms. The existing per-project 429 quotas (`records_per_minute`, `bytes_per_day`) stay, for abuse only.

**Built so far (ingest foundation)**

- Per-project abuse quotas: `projects.quota_records_per_minute` and `projects.quota_bytes_per_day` (NULL uses `ingest.quota.*`, 0 means unlimited) replace the install default for one project. The edge reads them with the API key, so they ride the key cache (60 s, or at once through the Valkey invalidation a change sends). Project admins read and set them at `GET`/`PUT /api/v1/projects/{slug}/ingest-quotas`; project usage and ingest status report the limits that apply.
- Spike protection, the first capture-limited reason: while a project's accepted records in the current minute exceed `max(ingest.spike.floor_per_minute, ingest.spike.multiplier × baseline)` (defaults 1000 and 3; the baseline is the average accepted records per minute over the last 7 complete UTC days, none before a full day of history), successful requests (status below 400) are stored as base records (headers and bodies dropped, `sampled` false) and the answer carries `X-APILens-Capture: limited` and `X-APILens-Capture-Reason: spike`. Errors, logs and spans keep full detail. Stripped records count in `apilens_ingest_capture_limited_total{reason="spike"}` and in the per-app usage field `limited:spike`. Without Valkey there is no spike protection (fail open). The billing reasons (`plan_limit`, `budget`, `restricted`) reuse the same path.

**Caps and budgets**

| Plan | Included use | Past it | Customer control |
| --- | --- | --- | --- |
| Free | 1M captures, 10k LLM calls | Hard cap: capture limited until the period resets | Upgrade |
| Team, Business | Plan allowance | Overage billed until the monthly budget is spent, then capture limited | Budget from $0 (a hard cap) to unlimited; optional cap per project |
| Enterprise | Commit | Overage at contract rate, no budget stop unless asked | Per-project caps |
| Trial | Team allowance | Capture limited | Add a card |

**Alerts** go to every org owner (the `billing.manage` permission) and the usage page at 50%, 80% and 100% of the allowance and at 80% and 100% of the budget. One email per threshold per period.

**Burst forgiveness**: up to 3 days a period, a day whose captures exceed 3× the project's 7-day daily average is billed at that average. A retry storm or a bot does not spend the month; three bursts a period cover deploy incidents without inviting abuse.

**Fair use**: base records are unlimited up to 50× the plan's captures; above that we ask the customer to talk to us before limiting anything. Body bytes past 20 GB per million captures cost $0.10 per GB.

The real-time check uses the Valkey counters, so it can run a few minutes behind. That error is in the customer's favour: a request admitted just past the cap is not billed when the ledger shows the cap was reached.

## Subscription lifecycle

An org is always in exactly one of seven states, stored on the org in Postgres and mirrored from Stripe webhooks. Every state still answers SDK calls with 2xx, so a billing problem never breaks the customer's own app.

```mermaid
stateDiagram-v2
    direction LR
    Trial: Trial (14 days of Team features, no card needed)
    Active: Active (paid: Team, Business or annual)
    PastDue: Past due (days 0 to 14, retries, full service)
    Restricted: Restricted (days 15 to 30, metrics only, read-only)
    Free: Free (1M captures a month, 7-day retention)
    Paused: Paused (up to 90 days, detail off, metrics kept)
    Purged: Purged (30 days after the org is deleted)

    Trial --> Active: card added
    Trial --> Free: trial ends, no card
    Active --> PastDue: charge fails
    PastDue --> Active: a retry or new card pays
    PastDue --> Restricted: unpaid after 14 days
    Restricted --> Free: unpaid on day 30
    Active --> Paused: pause
    Paused --> Active: resume
    Active --> Free: cancel or downgrade
    Free --> Active: upgrade
    Free --> Purged: org deleted
```

A customer on Free, Restricted or Paused can upgrade or pay at any time and returns to Active at once; any state can delete the org, which purges it 30 days later.

## Annual plans and commitments

Annual Team and Business are paid up front for 12 months with a **monthly** allowance (not a yearly pool), and overage is billed monthly in arrears. Enterprise uses an annual commit drawn down by usage.

| Question | Rule |
| --- | --- |
| Allowance | Monthly, reset each month on the anchor day. A yearly pool would let a customer spend 12 months' quota in one, and needs a credit ledger we do not want for self-serve. |
| Overage on an annual plan | A second subscription item, a monthly metered price, on the same anchor. Stripe needs matching intervals per subscription, so annual flat fee and monthly overage are two subscriptions (or a schedule) on one customer. |
| Discount | 17% (two months free) on the flat fee only; overage rates are the same as monthly. |
| Upgrade mid-term (Team to Business, monthly to annual) | Immediate. The new allowance applies from that day; the remaining annual fee is prorated and charged now (`always_invoice`); the renewal date stays (co-termed). |
| Downgrade mid-term | Not mid-term: it takes effect at renewal. Until then the paid plan stays. |
| Cancel annual | Stops renewal; no refund for unused months, except within 14 days of the first annual payment (full refund). |
| Renewal | Notice emailed 30 days before, with the price. Prices are locked for the term; a price change applies at the next renewal with 60 days' notice. |
| Enterprise commit | An annual commit (for example $12,000) becomes Stripe credit grants that metered usage draws down. Usage past the commit bills monthly at the contract rate; unused commit expires at term end (no rollover unless the contract says so). |
| True-up | None for self-serve (overage is already billed monthly). Enterprise: a usage review 60 days before renewal to resize the commit. |
| Pause | Not offered on annual plans (the customer paid for the year). |

## Stop, pause, resume, cancel

Nothing a customer does to their subscription deletes data on the spot: data ages out under the retention of the plan they end on, and only deleting the org erases everything, 30 days later.

| Action | Ingest | Stored data | Bill |
| --- | --- | --- | --- |
| Pause a project (exists today, `paused_at`) | That project's keys get 403 `project_paused`; the SDK drops batches on 4xx | Kept, ages out by retention | Unchanged; the project simply stops using quota |
| Pause the subscription (monthly plans, up to 90 days) | All projects capture-limited: base records and errors only, so dashboards keep working | Kept, read-only for detail search; ages out by retention | Usage to the pause date billed (`bill_for.outstanding_usage_through = now`), unused flat fee credited; $0 while paused |
| Resume | Full capture at once | Unchanged | New period starts that day (`billing_cycle_anchor = now`), charged on payment success (`resume_on_payment_success`), allowance resets |
| Auto-resume at 90 days | As resume | | If the charge fails, the org goes to Past due |
| Cancel (default: at period end) | Paid capture until period end, then the Free plan | Kept; from the change, retention follows Free (7 days for captures). Older detail is deleted 14 days later, after a banner and an export window | Final usage invoiced at period end; can be undone until then |
| Cancel immediately (support only) | Free plan at once | As above | Final usage invoiced now (`invoice_now`), unused flat fee credited to balance, refunded only if asked |
| Downgrade Business to Team | At period end | Captures older than 30 days deleted 14 days after the change, with a banner and export | New price next period |
| Reactivate within 30 days of cancel | Full capture | Whatever had not aged out | A new Stripe subscription linked to the same org (Stripe cannot revive a cancelled one) |
| Delete the org | Keys 403 at once | Purged 30 days later by the existing purge job (`project.deletion_grace`) | Final usage invoiced; subscription cancelled now |

Gaps ("we stopped sending for two weeks") need no rule: a quiet month bills only the flat fee, and quiet days never count against burst forgiveness.

## Payment failure

A failed payment narrows service in three steps over 30 days and never deletes data or breaks the customer's app; the org lands on Free if it stays unpaid.

| Days after the failed charge | State | Service | What we send |
| --- | --- | --- | --- |
| 0 to 14 | Past due | Full | Email on day 0, 3, 7 and 12; banner for owners; Stripe Smart Retries (up to 8 in 2 weeks) |
| 15 to 30 | Restricted | Capture limited (base records and errors only), no overage, settings read-only except billing | Email on day 15 and 25; banner for everyone in the org |
| 30 | Free | Free plan limits; Free retention applies, older detail deleted 14 days later | Final email with the deletion date and an export link |
| Any time | Back to Active | Full at once, the open invoice paid | Receipt |

- Hard declines (lost card, stolen card, authentication required) are not retried; the email asks for a new card at once.
- Indian cards: Stripe does not auto-retry India-issued cards, RBI rules need a pre-debit notice 24 hours ahead and fresh authentication for any off-session charge over ₹15,000. Indian customers on Business or above go on invoice billing (`send_invoice`, 15-day terms) or prepaid credits; overage invoices above ₹15,000 always go by invoice.
- Card expiry: Stripe's automatic card updater on, plus an email 30 days before a card expires.
- A plan change while an invoice is unpaid uses no proration, and the unpaid invoice is voided first, so Stripe does not credit time that was never paid.
- A dispute (chargeback) moves the org to Restricted at once, pending review.
- Service decisions read the subscription status we store from Stripe webhooks, never a live Stripe call on the ingest path.

## Edge cases

Forty cases, each with the rule we apply. Where a rule is set out in a section above, the table points to it.

| Area | Case | Rule |
| --- | --- | --- |
| Metering | SDK retries a batch the server already stored | Each batch carries an idempotency key (SDK batch id plus sequence); ingest drops a repeat within 24 hours, so it is stored and billed once |
| Metering | Rows arrive after their period's invoice closed | Counted in the open period; never reopen a closed invoice (Metering) |
| Metering | SDK clock hours or days off | Hour taken from receive time when the timestamp is over 5 minutes ahead or over 24 hours old |
| Metering | Ledger job down for hours | Each run recomputes 36 days, so it catches up; invoices wait for the watermark; alert when the watermark is over 2 hours behind |
| Metering | Ledger still behind 72 hours after period end (Stripe's grace limit) | Finalise with what is counted; the rest lands in the next period |
| Metering | Valkey down | Ingest fails open (as today), so caps lag; the ledger is unaffected and bills correctly; usage past a hard cap in that window is not billed |
| Metering | ClickHouse down | Ingest cannot store, so nothing is billed; SDKs retry for up to 5 minutes |
| Metering | Project deleted mid-period | Usage until deletion is billed; ledger rows outlive the ClickHouse purge |
| Metering | Project moved to another org (if we add transfer) | Ledger stores the project's org per hour, so each org pays for its own hours |
| Metering | Anchor on the 29th to 31st | Stripe bills on the month's last day in short months; quota windows follow the same dates |
| Metering | Customer disputes the count | The usage page shows captures per project per day from the same ledger, with CSV export; differences over 0.1% are investigated and credited |
| Capture | Old SDK or OpenTelemetry exporter ignores the remote policy | The server strips detail itself at the cap, so billing is right; only bandwidth is wasted |
| Capture | Kubernetes probes and health checks flood captures | SDK ignored paths and excluded endpoints are never captured, so never billed; the setup guide says so |
| Capture | Bot, attack or retry storm | Burst forgiveness (3 days a period), then the budget stops capture; base records keep counting |
| Capture | Dev and staging environments | Billed like production; customers set their sample rate to 0 for them in the remote policy |
| Capture | Huge payloads (multi-MB bodies) | SDK caps a body at 64 KB; past 20 GB per million captures, $0.10 per GB |
| Capture | Errors pass 100k past the cap | Errors also become base records; the usage page says so |
| Plans | Upgrade mid-period while already over the old allowance | Usage so far is invoiced at the old plan's rates; the new plan's full allowance starts at once (monthly: new anchor; annual: renewal kept) |
| Plans | Downgrade when this period's usage already exceeds the lower plan | No effect: downgrades take effect at period end |
| Plans | Upgrade then downgrade to game allowances | Upgrades invoice usage so far, downgrades wait for period end, so there is nothing to gain |
| Plans | Downgrade shortens retention | Older detail deleted 14 days after the change, with a banner and an export window |
| Plans | Budget lowered below what is already spent | Capture limited at once; what was used is billed |
| Plans | Budget raised after capture was limited | Full capture returns within a minute (next Valkey check) |
| Plans | Budget set to $0 on a paid plan | Behaves as a hard cap, like Free |
| Trial | Same person starts many trials | One trial per verified email domain (or per card fingerprint for public domains like gmail.com); captcha on sign-up |
| Trial | Many Free orgs to multiply the free allowance | A user can own at most 3 Free orgs; usage is checked per org |
| Trial | Card added on the trial's last day | Active from trial end; the anchor is the trial end date |
| Trial | First charge after the trial fails | Past due flow (Payment failure) |
| Lifecycle | Pause asked while Past due | Refused until the invoice is paid |
| Lifecycle | Resume and the card fails | Stays Paused (`resume_on_payment_success`) and the owner is told |
| Lifecycle | Cancel, then change of mind the same period | Undo the cancel (`cancel_at_period_end` = false); no new subscription |
| Lifecycle | Cancel, then return after the period ended | New Stripe subscription on the same org; data kept if not aged out |
| Lifecycle | Org deleted with an unpaid invoice | Purge goes ahead after 30 days; the invoice stays open and is chased by hand |
| Lifecycle | Last owner leaves or is removed | Not allowed: an org needs an owner, who is the billing contact |
| Lifecycle | Data deletion after cancel or downgrade | Always announced with a date, an export link and 14 days' notice; logged in the audit log |
| Annual | Annual customer wants monthly | At renewal |
| Annual | Enterprise commit used up in month 8 | Usage after that bills monthly at the contract rate; sales is told at 80% of the commit |
| Tax | Customer adds a GSTIN or VAT ID after an invoice | Credit note and a reissued invoice for that period |
| Tax | Customer changes billing country | Currency stays; a new currency needs a new Stripe customer, done by support |
| Self-hosted | Billing code in a self-hosted install | Off by default (`billing.enabled = false`); no caps, no meters, no calls to Stripe |

## Self-hosted and Enterprise

Self-hosted APILens stays free, MIT and unlimited, with no licence key: ADR 0002 says the business model is hosting and support, not licence gates. Enterprise sells what the code cannot: our people and our infrastructure.

- **Self-hosted, community**: everything, unlimited, community support. No phone-home, no usage reporting.
- **Self-hosted, supported** (Enterprise): an annual contract priced by the volume they run (their own usage page shows it) and the support level, not by a key in the binary. Includes upgrade and high-availability help, security fixes backported for 12 months, and a named contact.
- **Dedicated cloud** (Enterprise): a single-tenant APILens we run, in a region the customer picks; priced as the commit plus an infrastructure fee.
- If one day a paid self-hosted edition is wanted, the pattern would be an Ed25519-signed licence file checked offline, degrading to a warning (never stopping ingest) when it expires. That would need a new ADR replacing 0002; it is not part of this plan.
- Motadata bundling (APILens inside AIOps or ObserveOps deals) would use the same self-hosted, supported contract; see Open questions.

## Tax, invoicing and currency

Prices are in USD worldwide and INR in India, tax is computed by Stripe Tax, and exports from India are zero-rated under a LUT. All India GST points below come from secondary sources and need a chartered accountant's confirmation.

- **Currencies**: a USD price and an INR price per plan and per meter (Stripe needs a price per currency; credit grants must match the invoice currency). The customer's currency is fixed by their billing country at first payment.
- **India, domestic B2B**: 18% GST (IGST inter-state, CGST plus SGST intra-state); collect the customer's GSTIN at checkout for input credit.
- **Exports from India**: zero-rated under IGST section 16 with a Letter of Undertaking (CGST rule 96A), provided payment arrives in convertible foreign currency; keep Stripe's export payout advices as proof.
- **Overseas consumers (no business ID)**: may count as OIDAR supply with Indian GST obligations; place-of-supply evidence is IP, billing address and card country. Unverified; get advice before selling to individuals abroad.
- **EU, UK and others**: Stripe Tax computes VAT; reverse charge applies to businesses with a valid VAT ID.
- **Invoices**: Stripe-hosted, emailed to the billing contact, with the org name, tax IDs and a usage line per meter (captured requests, LLM calls, body GB past fair use).
- **Credits and refunds**: unused flat fee from a downgrade or immediate cancel goes to the customer balance, used on the next invoice; refunded to the card only on request (refund, then zero the balance). Goodwill and startup credits are promotional credit grants with an expiry date.

## Build plan

Six phases in order; each starts only when the gate before it is met. Phases 1 and 2 are useful on their own (an org usage page, per-org retention), even before anyone pays.

| Phase | What | Gate |
| --- | --- | --- |
| 0. Decide | Sign off prices and meters; Motadata bundling; INR prices; a CA on GST, LUT and OIDAR | This plan approved by the business owner |
| 1. Usage ledger | `captured` and `detail_bytes` in rollups; `usage_hours` ledger job; batch idempotency key; org usage page and CSV | Ledger matches ClickHouse within 0.1% for two weeks on the sandbox server |
| 2. Plans and per-org retention | Plans and entitlements tables; per-row TTL from the org's retention; `billing.enabled` flag (off when self-hosted) | A downgrade deletes only data past the new retention, after the 14-day notice |
| 3. Caps and budgets | Org state in Valkey; capture-limited ingest path; remote policy at the cap; alerts; budgets; burst forgiveness | A cap drill on the sandbox loses no base record and no error |
| 4. Stripe | Prices in USD and INR; checkout and portal; webhooks to org state; hourly meter events; reconciliation; dunning | All 40 edge cases pass in Stripe test mode with test clocks |
| 5. Launch | Pricing page and docs; Stripe Tax and LUT; invoice billing for India; paid beta with five customers | One full month of beta invoices reconciles with the ledger |

What exists already and is reused: per-project Valkey usage counters and the usage page, project pause (403) and the purge job, the remote capture policy on heartbeats, the `billing.manage` permission (owners only), and rollups that already count every request before sampling.

## Open questions

- [ ] Is APILens also sold inside Motadata AIOps or ObserveOps deals, and at what price per volume?
- [ ] INR prices: the same as USD at the exchange rate, or a lower India price (for example ₹1,499 for Team)?
- [ ] Which entity invoices (Indian or foreign), and does a CA confirm the GST, LUT and OIDAR treatment?
- [ ] Is overage on by default for Team (budget = plan price), or opt-in as Apitally does?
- [ ] Enterprise floor: is about $12,000 a year right for the Indian and Middle East market?
- [ ] Measure capture cost on one high-volume customer with large payloads before publishing prices.
- [ ] Confirm how OTLP server spans from non-APILens SDKs map to request rows, so they can be counted as captures.

## Sources

Pricing pages (opened 1 Dec 2026): [Apitally](https://apitally.io/pricing), [Moesif](https://moesif.com/price), [Moesif subscription docs](https://www.moesif.com/docs/platform/my-subscription), [Treblle](https://treblle.com/pricing), [Sentry](https://sentry.io/pricing/), [Sentry quotas](https://docs.sentry.io/pricing/quotas/), [Sentry spike protection](https://docs.sentry.io/pricing/quotas/spike-protection/), [Honeycomb](https://www.honeycomb.io/pricing), [Honeycomb usage](https://docs.honeycomb.io/get-started/manage-costs/how-honeycomb-calculates-usage.md), [PostHog](https://posthog.com/pricing), [PostHog limits and alerts](https://posthog.com/docs/billing/limits-alerts), [Datadog](https://www.datadoghq.com/pricing/list/), [Datadog log billing](https://docs.datadoghq.com/account_management/billing/log_management/), [New Relic](https://newrelic.com/pricing), [Axiom](https://axiom.co/pricing), [Better Stack](https://betterstack.com/pricing), [Grafana Cloud](https://grafana.com/pricing/), [LaunchDarkly](https://launchdarkly.com/pricing/), [SigNoz](https://signoz.io/pricing/).

Billing mechanics: [Stripe recording usage](https://docs.stripe.com/billing/subscriptions/usage-based/recording-usage-api), [Stripe meters](https://docs.stripe.com/billing/subscriptions/usage-based/meters/configure), [Stripe grace period](https://docs.stripe.com/billing/subscriptions/usage-based/configure-grace-period), [Stripe prorations](https://docs.stripe.com/billing/subscriptions/prorations), [Stripe billing credits](https://docs.stripe.com/billing/subscriptions/usage-based/billing-credits), [Stripe pause](https://docs.stripe.com/billing/subscriptions/pause), [Stripe pause payment](https://docs.stripe.com/billing/subscriptions/pause-payment), [Stripe cancel](https://docs.stripe.com/billing/subscriptions/cancel), [Stripe free trials](https://docs.stripe.com/billing/subscriptions/trials/free-trials), [Stripe Smart Retries](https://docs.stripe.com/billing/revenue-recovery/smart-retries), [Stripe India recurring payments](https://docs.stripe.com/india-recurring-payments), [Stripe thresholds](https://docs.stripe.com/billing/subscriptions/usage-based/thresholds), [Stripe alerts](https://docs.stripe.com/billing/subscriptions/usage-based/alerts), [Metronome prioritization](https://docs.metronome.com/guides/pricing-packaging/apply-credits-and-commits/prioritization-rules), [Orb amend usage](https://docs.withorb.com/reference/amend-usage).

India GST (secondary, to confirm): [Stripe on India GST](https://stripe.com/resources/more/india-gst-rate), [Razorpay on export of services](https://razorpay.com/blog/conditions-for-export-of-services-under-gst/), [IndiaFilings on export of services](https://www.indiafilings.com/gst/export-of-services).

Code facts come from the main-sandbox branch of the APILens repository: `internal/ingest/quota.go`, `internal/ingest/usage.go`, `internal/platform/config/retention.go`, `packages/sdk-python/apilens/client/_sampling.py` and `client.py`, `internal/controlplane/purge/purge.go`, and `docs/adr/0002-open-source-only.md`.
