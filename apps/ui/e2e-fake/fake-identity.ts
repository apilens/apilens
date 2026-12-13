// A fake identity server plus a fake OAuth provider and a fake OIDC identity provider for the
// social sign-in (#317), two-factor step (#320), organization SSO (#323), account settings (#339),
// profile (#340), sessions (#343), connected accounts (#344), Security → Passkeys (#341),
// two-factor settings (#342), organization members (#345), invitations (#346) and project API keys (#350)
// browser tests.
// It mirrors the real contract (internal/identity/oauth.go, oauth_callback.go, handoff_redeem.go):
//
//   GET  /api/v1/auth/providers                    google and github enabled
//   GET  /api/v1/auth/oauth/{provider}/start       checks `next`, keeps a state, 302 to the provider;
//                                                  intent=link needs a Bearer token
//   GET  /fake-provider/authorize                  consent page: "Authorize", "Use a taken account" or "Deny"
//   GET  /api/v1/auth/oauth/{provider}/callback    302 to {ui}/auth/callback?code=… or /sign-in?error=…;
//                                                  intent=link: 302 to {ui}{next}?linked=… (or error=oauth_identity_taken)
//   GET  /api/v1/users/me/identities               the connected accounts
//   DELETE /api/v1/users/me/identities/{id}        204, or 410 oauth_identity_gone
//   POST /api/v1/auth/handoff                      redeems a one-time code (session bundle or 2fa_required)
//   POST /api/v1/auth/2fa/exchange                 spends a pre-auth token with a TOTP or backup code
//   POST /api/v1/auth/logout                       204
//   GET  /api/v1/users/me/context                  one org (acme) with one project (shop); the
//                                                  role and capabilities follow the fake user's role,
//                                                  or the `capabilities` seeded for them; `sections`
//                                                  as /__fake/sections set them (all off by default)
//   POST /__fake/sections {incidents?, errors?, notification_channels?, detectors?}
//   POST /__fake/repository-connection {instance_admin?, app?, kind?: "github"|"gitlab", connection?: "active"|"broken", repositories?, picked?}
//                                                  the instance GitHub App, acme's Repository connection and the repositories it grants
//                                                  (Incidents v2 tickets 18 and 20); reset by /__fake/sections. The fake GitHub's browser pages are
//                                                  POST /__fake/github/settings/apps/new and GET /__fake/github/apps/apilens-fake/installations/new;
//                                                  GitLab's authorize page is GET /__fake/gitlab/oauth/authorize
//                                                  test hook: the released sections every context
//                                                  reports; an omitted one is off, so {} resets
//   GET  /api/v1/users/me/sessions                 the signed-in user's sessions: this one + two seeded
//   DELETE /api/v1/users/me/sessions/{id}          204 (also for an unknown id)
//   POST /api/v1/users/me/sessions/revoke-others   {revoked}
//   POST /api/v1/auth/passkeys/register/options    creation options for the signed-in user
//   POST /api/v1/auth/passkeys/register/verify     checks clientDataJSON (type, challenge, origin) and
//                                                  stores the passkey; no attestation crypto
//   GET|PATCH|DELETE /api/v1/users/me/passkeys[/{id}]
//                                                  list, rename, remove the signed-in user's passkeys
//   GET  /api/v1/auth/2fa/status                   two-factor settings (#342), per access token:
//   POST /api/v1/auth/2fa/enable                   enable, verify, disable and regenerate as in
//   POST /api/v1/auth/2fa/verify                   internal/identity/twofactor.go
//   POST /api/v1/auth/2fa/disable
//   POST /api/v1/auth/2fa/backup-codes/regenerate
//   POST /api/v1/auth/reauth/options              re-authentication (#803): passkey when the user has one, totp
//   POST /api/v1/auth/reauth/verify               when two-factor is on, else email (code 123456 once sent);
//                                                  verify answers a new access token for the same session and
//                                                  clears `stale`
//   GET|PATCH /api/v1/users/me                     the fake user; PATCH renames it and saves
//                                                  preferences.home per user (#328)
//   PATCH /api/v1/users/me/onboarding              saves the step, completed and merges the answers per user (#327);
//                                                  the context reports them. An org_slug of
//                                                  `unavailable` answers 503 unavailable
//   GET  /api/v1/orgs/slug-available?slug=         acme, beta, globex, admin, apilens and created slugs are
//                                                  taken (with free suggestions); `race-lost` is available
//   POST /api/v1/orgs                              creates an org the user owns (in their context);
//                                                  slug_taken + suggestions for taken slugs and `race-lost` (#330)
//   GET|DELETE /api/v1/orgs/{slug}                 an org in the user's context (#802); only an org the user
//                                                  owns and created (or seeded as `orgs`) can be deleted, else 403
//   GET  /api/v1/projects/slug-available?slug=     shop, storefront, admin and created project slugs are
//                                                  taken (with free suggestions); `race-lost` is available
//   POST /api/v1/orgs/{slug}/projects              creates a project in an org the user belongs to (in their
//                                                  context; viewers 403); slug_taken as for orgs (#331).
//                                                  In the organization `project-fails` it answers 500, and
//                                                  in `every-address-taken` slug_taken for every address,
//                                                  its own suggestion included
//   POST /api/v1/users/me/email/change            `taken@example.com` answers email_taken
//   POST /api/v1/users/me/email/confirm            code 123456 moves the email, anything else invalid_code
//   DELETE /api/v1/users/me                        owner_transfer_required while the user is acme's only owner
//   POST /__fake/profile {name?, email?, sole_owner?}
//                                                  test hook: resets the fake user's profile state
//   GET  /api/v1/auth/sso/lookup?email=            acme.example.com: Acme, enforced;
//                                                  beta.example.com: Beta, not enforced; else none
//   GET  /api/v1/auth/sso/{org}/start              keeps a state, 302 to the fake IdP's authorize
//   GET  /fake-idp/authorize                       IdP sign-in page: "Sign in" or "Cancel"
//   GET  /api/v1/auth/sso/{org}/callback           302 to {ui}/auth/callback?code=… or /sign-in?error=…
//   POST /api/v1/auth/email/start                  403 sso_required (+ start_url) on an enforced
//                                                  domain, else {sent: true} (never sends mail) and keeps
//                                                  an outstanding code for the address (with `next`)
//   POST /api/v1/auth/email/verify                 {email, code, remember?} as internal/identity/email_verify.go:
//                                                  the code is 211226 (FAKE_IDENTITY_OTP overrides it; six
//                                                  digits), spaces and hyphens ignored, for an address that
//                                                  called email/start in the last 15 minutes. Answers the
//                                                  session bundle (next: the start's `next`, else
//                                                  /onboarding/welcome); the Next.js Route Handler sets the
//                                                  cookie. Single use; invalid_code (400) for a wrong code or
//                                                  no outstanding code, code_expired (400), and the fifth
//                                                  wrong code answers too_many_attempts (429) until a new
//                                                  start. No 2FA or rate limit here
//   GET  /api/v1/orgs/acme/members                 the signed-in user plus seeded @example.com members
//   PATCH/DELETE /api/v1/orgs/acme/members/{id}    role change / removal with the API's owner rules
//   POST /api/v1/orgs/acme/transfer-ownership      owners only; the caller becomes an admin
//   GET  /api/v1/orgs/acme/invitations             pending invitations (three seeded per user), newest first
//   POST /api/v1/orgs/acme/invitations             records each new address, answers one result per address;
//                                                  also on orgs the user created in onboarding (#336), where
//                                                  they are the only member; down@example.com answers 503
//                                                  `project_grants` [{project: "shop", role}] (#809) need
//                                                  access.manage on shop (403 forbidden, nothing created) and
//                                                  land in shop's pending invitations instead
//   POST /api/v1/orgs/acme/invitations/{id}/resend 5-minute cooldown (429 rate_limited + retry_after)
//   DELETE /api/v1/orgs/acme/invitations/{id}      revoke; 410 invite_expired when already gone (both
//                                                  also act on shop's pending invitations)
//   GET|PUT|DELETE /api/v1/orgs/acme/sso           the signed-in user's own SSO connection (#348),
//                                                  owners only; enforce needs `last_login_at` (sso_untested)
//   POST /api/v1/orgs/acme/sso/test                discovery: an issuer containing "broken" is
//                                                  unreachable, any other one answers its endpoints
//   GET|POST /api/v1/projects/shop/api-keys        list (newest first), create (raw key once); also
//                                                  on projects the user created in onboarding (#333);
//   DELETE /api/v1/projects/shop/api-keys/{id}     revoke (204, or 410 api_key_gone). Creating and
//                                                  revoking answer 403 without the capability
//   PUT  /api/v1/projects/shop/api-keys/{id}/access an ingest key's app access: {can_create_apps, app_ids}
//                                                  (null: every app; a limited key never creates apps)
//   POST /api/v1/projects/shop/api-keys/{id}/rotate {overlap} (#804): a successor with the same name, scopes,
//                                                  apps, environments and rate limit (raw key once) plus the
//                                                  old key as `previous`, working until the overlap ends;
//                                                  key_not_active (409) for a revoked, expired or rotated key
//   GET|PATCH /api/v1/projects/shop/access         who has access and the default access (#804): q, role,
//                                                  source, limit, cursor; PATCH {default_access} (?dry_run=true
//                                                  changes nothing) counts who loses access; needs access.manage
//   PUT|DELETE /api/v1/projects/shop/members/{id}  grant/change a direct role (not_org_member 409 for anyone
//                                                  else) or remove it (204); need access.manage
//   GET  /api/v1/projects/shop/invitations         pending org invitations carrying a shop role; needs access.manage
//   POST /__fake/access {members?, default_access?, invitations?, down?}
//                                                  test hook: replaces shop's people, default access and
//                                                  invitations; an omitted field goes back to the measured
//                                                  seed (9 people with mixed sources), so {} resets; `down`:
//                                                  those reads answer 503. The person with email
//                                                  you@example.com is the signed-in user
//   GET  /api/v1/{projects|orgs}/{slug}/audit-events[/actions|/export]
//                                                  shop's and acme's audit log (#804): newest first, filtered
//                                                  by actor, action (prefix with a trailing dot), target_type,
//                                                  from, to, q; paged by limit and cursor; the CSV export with
//                                                  the API's columns. Project reads need audit.read, org reads
//                                                  an org owner or admin
//   POST /__fake/audit {events?, retention_days?, down?}
//                                                  test hook: replaces the audit log; omitted, the measured
//                                                  seed (40 events over three weeks) is back, so {} resets
//   GET  /api/v1/projects/shop/apps                shop's apps with origin and lifecycle (the first is the
//                                                  default unless seeded); PATCH/DELETE .../apps/{id} and
//                                                  POST .../apps/{id}/{archive|restore|acknowledge|merge}
//                                                  need capture.manage (403 otherwise)
//   GET  /api/v1/projects/shop/app-rejections      records rejected for app names, as /__fake/apps seeded them
//   GET  /api/v1/projects/{slug}/ingest-status     {received, first_at, last_at, count_1h} of shop or a
//                                                  project the user created (#334); 403 otherwise
//   POST /v1/requests                              the ingest edge's v1 endpoint (#334): an X-API-Key
//                                                  created here records the requests on its project
//                                                  ({accepted}); anything else answers 401
//   GET  /api/v1/requests?project=                 query reads as the session (#335): the rows the fake
//   GET  /api/v1/traffic/summary?project=          edge stored for shop or a project the user created,
//   GET  /api/v1/traffic/endpoints?project=        newest first, and totals/p95 over them; 404 otherwise
//   GET  /api/v1/traffic/timeseries?project=       with a `/__fake/traffic` seed for the project (#592), the
//                                                  summary, endpoints and timeseries reads answer the seed of
//                                                  `env` (else of "", all environments); without one, no points
//   POST /__fake/traffic {project, envs: {"": {summary, points, endpoints}, production: …}}
//                                                  test hook: what those answer for `project`; envs {} forgets it
//   GET  /api/v1/endpoints/{method}/{path}/{requests|errors|latency|transfer}?project=
//                                                  one endpoint's detail reads (#593) as seeded, else empty;
//                                                  every read is logged with its query
//   POST /__fake/endpoint {project, method, path, tabs: {requests?, errors?, latency?, transfer?}, apps?: {<app id>: tabs}}
//                                                  test hook: what those answer; clears the log and that endpoint's settings
//   GET  /__fake/endpoint-reads                    test hook: the logged reads [{tab, method, path, query}]
//   GET|PUT /api/v1/apps/{id}/endpoints/{method}/{path}/settings
//                                                  an endpoint's settings (#593): defaults until saved; PUT
//                                                  answers 403 without capture.manage
//   GET  /api/v1/errors/status?project=            the errors dashboard (#594), computed from the rows
//   GET  /api/v1/errors/status/{code}?project=     `/__fake/errors` seeded: a status code an endpoint's
//   GET  /api/v1/errors?project=                   saved settings (any app) mark as expected is no error
//   POST /__fake/errors {project, buckets, requests, rows, down?, previous?}
//                                                  test hook: bucket starts, requests per bucket and error
//                                                  rows [{method, path, status_code, bucket, count, consumer_id?,
//                                                  consumer_name?, validation_errors?, exceptions?}]; forgets
//                                                  the settings of those endpoints; down: those reads answer 503
//   GET  /api/v1/traffic/latency?project=&env=     the Performance page's report (#595) as seeded, its Apdex
//                                                  scored over the seed's response times against shop's
//                                                  first app threshold (else 500 ms); empty without a seed
//   GET  /api/v1/requests/slowest?project=&env=&app=&limit=
//                                                  the Performance page's slowest requests (#1001): the seed's
//                                                  `slowest` rows, slowest first; none without a seed
//   POST /__fake/performance {project, latency?, samples_ms?, endpoints?, slowest?, down?, slowest_down?}
//                                                  test hook: what that answers, and what the Performance
//                                                  page's `/traffic/endpoints?limit=500` and
//                                                  `/requests/slowest` reads answer (`down`: all answer
//                                                  503; `slowest_down`: only the slowest requests);
//                                                  clears the app thresholds
//   GET|PUT /api/v1/apps/{id}/settings             an app's response time threshold (#595): null until
//                                                  saved; PUT answers 403 without capture.manage
//   PUT  /api/v1/projects/shop/issues/{id}/status  {status}: resolve, ignore or unresolve an Issue (ticket 12); 403
//                                                  without incidents.respond; reset by /__fake/sections
//   GET  /api/v1/issues?project=, /api/v1/issues/{id}  two fixed Issues of shop (Incidents ticket 11) and the
//                                                  detail of either, with sample events and stack traces;
//                                                  with source=response, the one 412 response Issue (ticket 13)
//   PUT  /api/v1/projects/shop/issues/server-caused  {app_id, fingerprint, state}: confirm or reject the 412 response
//                                                  Issue (403 without incidents.respond); reset by /__fake/sections
//   GET  /api/v1/deploys/changes?project=          deploys with before/after numbers (#597), as seeded
//   POST /__fake/deploys {project, deploys}        test hook: what that answers for `project`
//   GET  /api/v1/consumers?project=&group=&search=&sort=&limit=&offset=  consumers of shop (#596) as seeded,
//                                                  each with its seeded SDK consumer_group; `group` filters by it
//   GET  /api/v1/consumers/{consumer_id}?project=  detail as seeded, recent lists paged by limit/offset
//   GET  /api/v1/consumer-groups?project=          the seeded consumers rolled up by consumer_group
//   GET  /api/v1/anonymous-callers?project=&limit= requests without a consumer and their top callers (#989), as
//                                                  seeded by /__fake/consumers {anonymous}; zero when not seeded
//   GET  /api/v1/ai/presence?project=              whether /__fake/ai seeded the project (ADR 0011)
//   GET  /api/v1/ai/overview?project=              the overview /__fake/ai seeded, else one without calls
//   GET  /api/v1/ai/calls?project=&...            the seeded calls, narrowed by model, status, consumer and path, paged
//   GET  /api/v1/ai/calls/{id}?project=            one seeded call, with its seeded request id ("" when none) and content (a row's `content`, else state none)
//   GET  /api/v1/ai/models?project=                the seeded models
//   GET  /api/v1/ai/sessions?project=             the seeded sessions, narrowed by agent and tool, paged
//   GET  /api/v1/ai/sessions/{key}?project=       one seeded session thread (404 when not seeded)
//   GET  /api/v1/ai/tools-agents?project=         the seeded agents and tools (P7.7)
//   POST /__fake/ai {project, overview, calls?, models?, sessions?, threads?, agents?, tools?}  test hook: what those answer, seeded by hand for screenshots
//   POST /__fake/consumers {project, summary, points, consumers, details, anonymous?, ai_totals?}
//     (ai_totals: the AI spend column, seeded by hand for screenshots of the Consumers page)
//                                                  test hook: what those answer
//   POST /__fake/requests {project, rows}          test hook: `GET /api/v1/requests` answers `rows` for
//                                                  `project` (narrowed by method, path, consumer_id,
//                                                  status and app, #586, #983, #975) instead of what the
//                                                  edge stored (#585); rows null forgets it;
//                                                  `environments` sets shop's in the context (#975)
//   GET  /api/v1/requests/{id}?project=            one request (#588): the seeded row with that `id`, merged with
//                                                  its `detail` ({request?, spans?, logs?, llm_calls?, llm_summary?}); 404 for any other id
//   POST /__fake/query-down {project, down}        test hook: those reads answer 503 for `project`
//   GET  /api/v1/requests/timeline?project=        the Explore timeline (#587): the seeded request rows in the
//                                                  window counted per bucket by status class; the log's seed
//                                                  also honours from/to
//   POST /__fake/timeline-down {project, down}     test hook: only the timeline answers 503 for `project`
//   GET  /api/v1/requests/facets?project=&field=   Explore's facet counts (#1052): the seeded rows in the
//                                                  window under every `filter=` condition but the field's,
//                                                  counted per value, `limit` from `offset` with `has_more`; `/__fake/facets-down` makes them 503
//   (requests, timeline and facets all honour `filter=field:op:value` conditions, #1052)
//   GET  /api/v1/project?project=shop              shop's apps (#598): one app `shop` unless seeded
//   GET|PUT /api/v1/apps/{id}/capture-policy       the app's capture policy (#598): everything captured
//                                                  until saved; PUT answers 403 without capture.manage
//   GET  /api/v1/apps/{id}/metadata                what the app's SDKs reported, per environment (#598)
//   GET|POST /api/v1/projects/shop/alerts/rules    shop's alert rules (#610): list (by name) and create; an app
//   GET|PUT|DELETE /api/v1/projects/shop/alerts/rules/{id}  that is not shop's answers 422
//   GET|POST /api/v1/projects/shop/alerts/channels shop's notification channels (#610), configs never returned; a name
//   PUT|DELETE /api/v1/projects/shop/alerts/channels/{id}   taken ignoring case answers 409
//   POST /api/v1/projects/shop/alerts/channels/{id}/test    a test send: 200 {sent}, or 502 for a channel
//                                                  whose config URL contains "gone" (HTTP 410 in the detail)
//   GET  /api/v1/projects/shop/alerts/events?rule_id=&limit=&cursor=  events newest first, paged
//   GET  /api/v1/projects/{slug}/incidents         (?rule= the rule's own) Incidents, one per alert event (INC-n), unresolved first,
//                                                  ?state=&environment=&app= (empty for created projects);
//                                                  alert writes answer 403 without alerts.manage
//   GET  /api/v1/projects/{slug}/incidents/open-count   {open}
//   GET  /api/v1/projects/{slug}/incidents/{ref}   the Incident with its Alerts and Timeline; 404 for another number
//   POST .../incidents/{ref}/(acknowledge|resolve|reopen|comments), PUT .../(assignee|title|severity)   respond actions (ticket 09):
//                                                  403 without incidents.respond, 409 for a state that does not allow it
//   GET  .../incidents/{ref}/impact                 the Impact /__fake/alerts {impact: {rule, value}} seeded (empty when unseeded)
//   GET  .../incidents/{ref}/breakdowns             the Breakdowns /__fake/alerts {breakdowns: {rule, value}} seeded (not computed when unseeded)
//   GET  .../incidents/{ref}/evidence               the Evidence /__fake/alerts {evidence: {rule, value}} seeded (not captured when unseeded)
//   GET  .../incidents/assignees                   {members} the assignee picker lists
//   GET /api/v1/projects/shop/detectors, PUT .../detectors/error_burn {enabled}
//                                                  shop's Error burn switch (on by default); writes answer 403
//                                                  without alerts.manage
//   GET|POST .../incidents/{ref}/links, DELETE .../links/{id}   and the same under .../issues/{id}/links (ticket 24): {links}; writes need
//                                                  incidents.respond; an Incident's add and remove land in its Timeline
//   POST /__fake/alerts {ingest_degraded?: boolean} makes the Incidents list report APILens's own ingest as degraded (ticket 18)
//   PUT  .../incidents/{ref}/cause {issue_id}      makes an Issue the Cause (ticket 15; needs a Cause seeded by /__fake/alerts {cause: rule}: the 412
//                                                  response Issue at 70%, the KeyError Issue related at 30%); Issue detail lists its incidents with the role
//   POST /__fake/alerts {rule?: {name, metric?, environment?, app_id?}, trigger?: {rule, value, severity?}, cause?: rule, resolve?: rule, reset?}
//                                                  test hook: the evaluator's part: add a rule, open an event
//                                                  (and its Incident) for the rule named `rule` (notified only
//                                                  when it has a channel), resolve its open one, or forget every
//                                                  rule, channel and event
//   GET  /api/v1/apps/{id}/ingest-stats?project=shop&days=
//                                                  the app's ingest-edge counters per UTC day (#602):
//                                                  all zero unless seeded; 503 when seeded `ingest: "off"`
//   GET  /api/v1/apps/{id}/status?project=shop     the app's status with its SDK counters (#602): no
//                                                  instance seen unless seeded `sdk_stats`; a seeded
//                                                  `status` (#591) overrides any field of the read
//   GET  /api/v1/traffic/{summary|timeseries}?app= one app's traffic (#591): its `traffic` seed
//                                                  ({summary, points}), else none
//   GET  /api/v1/traffic/endpoints?app=            one app's endpoints (#995) when its `traffic` seed has
//                                                  `endpoints`; else as below
//   GET  /api/v1/deploys/changes?app=              one app's deploys (#995) when it was seeded `deploys`;
//                                                  else as below
//   GET  /api/v1/projects/shop/usage?days=       project usage (#819): the seeded ingest days summed over
//                                                  shop's apps (a day may add rejected_by, environments,
//                                                  bytes); 503 when an app's ingest is "off", 500 when
//                                                  seeded usage: "error"; quota from /__fake/apps {quota}
//   GET  /api/v1/apps/{id}/resources?project=shop&metric=&range=&environment=&instance=&container=
//                                                  one resources series (M7 #1123) of the app's seeded
//                                                  `resources` scenario (see resourceScenario); 422 for an
//                                                  unknown metric
//   GET  /api/v1/apps/{id}/instance-events?project=shop&range=&environment=
//                                                  the scenario's restarts and OOM kills (M7 #1126)
//   POST /__fake/apps {apps}                       test hook: replaces shop's apps [{id, slug, name,
//                                                  policy?, environments?, ingest?, sdk_stats?, status?,
//                                                  traffic?, deploys?, managed?, resources? (a scenario name,
//                                                  M7)}], their policies, reports, health
//                                                  counters, SDK status, traffic and lifecycle (managed:
//                                                  any ManagedApp field), plus {rejections?}
//   POST /__fake/ingested {project?, last_at}      test hook (#817): when the edge last stored data for a
//                                                  project (default shop); null forgets it
//   GET|POST /api/v1/projects/shop/ai/price-overrides, PUT|DELETE .../{id}   shop's AI prices (P9.1);
//                                                  writes answer 403 without capture.manage
//   GET  /api/v1/projects/shop/ai/price-catalog?q= a few list prices matching every word of q
//   POST /__fake/price-overrides {overrides}       test hook: shop's AI prices, seeded by hand for screenshots
//   GET|PUT /api/v1/projects/shop/privacy-policy   shop's server-side deny list (#599): only the defaults
//   GET|PUT /api/v1/projects/shop/ai-content       whether shop stores LLM call prompts and replies (P8.3): on, the org allows it
//                                                  until saved; PUT answers 403 without project.update and
//                                                  invalid_request naming a pattern JavaScript cannot compile
//   POST /__fake/privacy {}                        test hook: forgets shop's saved deny list
//   GET|PATCH /api/v1/projects/shop                shop with its repository link and commit/release URL
//                                                  templates (#820); PATCH {repository_url} answers 403
//                                                  without project.update and invalid_request with the
//                                                  API's reason (detail) for a link it refuses; "" removes it
//   POST /__fake/repository {}                     test hook: forgets shop's repository link
//   GET|POST /api/v1/projects/shop/alerts/health-checks, DELETE .../{id}, GET .../{id}/events
//                                                  shop's health checks and their failures (#608): none
//                                                  unless seeded; POST answers 422 for a private address
//   POST /__fake/health-checks {checks, events?}   test hook: replaces shop's health checks and, by
//                                                  check id, their failures
//   POST /__fake/handoff {next, role?, totp_secret?, backup_codes?, passkeys?, capabilities?, api_keys?, sso?, stale?, extra?, invitations?, no_orgs?}
//                                                  `extra: {members?, invitations?, sessions?}` adds that many
//                                                  numbered @example.com rows to each list (paging tests);
//                                                  test hook: a code whose bundle carries any `next`;
//                                                  `role` is the user's role in acme (default owner);
//                                                  with `totp_secret` (base32) it answers 2fa_required;
//                                                  `passkeys` seeds the new user's passkey list,
//                                                  `capabilities` their actions on shop, `api_keys`
//                                                  shop's keys as that user sees them ("measured": four keys
//                                                  in different states, #804);
//                                                  `sso` seeds acme's SSO connection (fields of the read),
//                                                  `stale` makes /2fa/enable and creating an API key
//                                                  answer reauth_required until /auth/reauth/verify;
//                                                  `joinable` [{slug, name, member_initials?, member_count?,
//                                                  projects?: [slug]}] seeds the orgs they may join (#329);
//                                                  `orgs` [{slug, name}] seeds orgs they own (#802);
//                                                  `invitations` [{org_slug, org_name?, role?,
//                                                  invited_by_name?, projects?: [slug]}] seeds the invitations
//                                                  waiting for their address; `no_orgs` gives them no
//                                                  organization at all, as a first sign-in has
//   GET  /__fake/orgs-created                      test hook: the slugs of the organizations `POST /orgs` made,
//                                                  seeded `orgs` included
//   POST /__fake/invitations {id, state}          test hook: "revoked" drops that invitation (accepting it
//                                                  then answers 404), anything else marks it accepted
//                                                  (409 invitation_not_pending), as if done elsewhere
//   POST /__fake/identities {identities}          test hook: replaces the connected accounts
//   GET  /api/v1/auth/invitations/{token}          invitation landing (#337): inv_globex (for
//                                                  you@example.com), inv_other (another address),
//                                                  inv_expired (invite_expired), inv_checkout (you@example.com,
//                                                  carrying a Viewer role on Globex's Checkout, #809); else invalid_token
//   POST /api/v1/auth/invitations/{token}/accept   joins globex (project storefront) as a member, plus
//                                                  checkout as a viewer for inv_checkout;
//                                                  invite_email_mismatch for inv_other
//                                                  minus those joined; none unless seeded
//   GET  /api/v1/users/me/invitations              the invitations seeded as `invitations` for the user, minus
//                                                  the accepted ones; none unless seeded
//   POST /api/v1/users/me/invitations/{id}/accept  joins that invitation's organization with its projects
//                                                  (it then shows in the context); 404 not_found for an
//                                                  unknown id, 409 invitation_not_pending once accepted
//                                                  the context with its projects); 403 forbidden otherwise
//   GET|PATCH|DELETE /api/v1/projects/shop         project settings (#805): the project; PATCH {name,
//                                                  description, repository_url} needs project.update
//                                                  (slug_immutable for another slug, invalid_request 400
//                                                  with the reason for a refused value, the link checked
//                                                  as #820 above); DELETE {confirm}
//                                                  needs project.delete and a recent sign-in, answers the
//                                                  DeletedProject (confirmation_mismatch 422) and shop
//                                                  answers 404 until restored
//   POST /api/v1/projects/shop/{rename|pause|resume}  need project.delete; rename {slug} needs a recent
//                                                  sign-in, answers slug_taken 409 for a taken slug, and
//                                                  the old slug keeps resolving. The context lists shop
//                                                  under its current slug and leaves it out once deleted
//   GET  /api/v1/orgs/acme/projects/deleted        acme's deleted projects (one seeded, plus shop once
//   POST /api/v1/orgs/acme/projects/{id}/restore   deleted); org owners and admins; restore needs a
//                                                  recent sign-in
//   GET|POST /api/v1/projects/shop/environments    shop's environments in order (five seeded: in use,
//   PUT  .../environments/order                    new, empty and hidden); add {name}, reorder {names},
//   PATCH|DELETE .../environments/{name}           patch {is_production, color, hidden, position};
//                                                  DELETE answers environment_in_use 409 for one with
//                                                  data, a pinned key or a health check. Changes need
//                                                  project.update
//   GET  /api/v1/projects/shop/retention           the retention per signal at the install defaults
//   POST /__fake/project {project?, deleted?, down?}  test hooks: replace shop's fields, the deleted
//   POST /__fake/environments {environments?}      projects, the environments, the retention signals;
//   POST /__fake/retention {signals?, delay_ms?}   an omitted field goes back to the measured seed, so
//                                                  {} resets; `down`: shop's settings reads answer 503;
//                                                  `delay_ms`: the retention read waits that long
//
// Nothing here sends mail or talks to a real provider. Run with
// `node --experimental-strip-types e2e-fake/fake-identity.ts` (Playwright starts it).
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { type IncomingMessage, type ServerResponse, createServer } from "node:http";

const PORT = Number(process.env.FAKE_IDENTITY_PORT ?? 18080);
const UI_URL = (process.env.FAKE_IDENTITY_UI_URL ?? "http://localhost:3210").replace(/\/+$/, "");
const SELF = `http://localhost:${PORT}`;
const PROVIDERS = new Set(["google", "github"]);

/** Organizations with an SSO connection, by email domain (internal/identity/sso_lookup.go). */
const SSO_ORGS: Record<string, { slug: string; name: string; enforce: boolean }> = {
  "acme.example.com": { slug: "acme", name: "Acme", enforce: true },
  "beta.example.com": { slug: "beta", name: "Beta", enforce: false },
};
const ssoStartUrl = (slug: string) => `${SELF}/api/v1/auth/sso/${encodeURIComponent(slug)}/start`;
const ssoOrgFor = (email: string) => SSO_ORGS[email.trim().toLowerCase().split("@")[1] ?? ""];

interface SSOState {
  org: string;
  next: string;
  loginHint: string;
  remember: boolean;
}
const ssoStates = new Map<string, SSOState>();

interface State {
  provider: string;
  next: string;
  remember: boolean;
  intent: "login" | "link";
}

interface Identity {
  id: string;
  provider: string;
  email: string | null;
  name: string;
  username: string;
  avatar_url: string;
  created_at: string;
  last_login_at: string | null;
}

/** The connected accounts of every fake user (tests run one at a time). */
let identities: Identity[] = [];

interface PreAuth {
  secret: Buffer;
  backupCodes: Set<string>;
  next: string;
  attempts: number;
}

/** Two-factor settings of one signed-in fake user, keyed by their access token. */
interface Totp {
  pending: Buffer | null;
  secret: Buffer | null;
  confirmedAt: string | null;
  backupCodes: Set<string>;
  /** The sign-in is "too old" for enabling (identity's 10-minute reauth window). */
  stale: boolean;
}

const states = new Map<string, State>();
const totps = new Map<string, Totp>();
const handoffs = new Map<string, unknown>();
const preAuths = new Map<string, PreAuth>();
const token = () => randomBytes(24).toString("base64url");

/** Mirrors identity.PreAuthMaxAttempts. */
const PRE_AUTH_MAX_ATTEMPTS = 5;

/** The one-time code every fake sign-in email "carries" (identity.dev_email_code in the real stack). */
const EMAIL_OTP = process.env.FAKE_IDENTITY_OTP || "211226";
if (!/^[0-9]{6}$/.test(EMAIL_OTP)) throw new Error("FAKE_IDENTITY_OTP: want 6 digits");
/** Mirrors emailauth.TTL and emailauth.MaxAttempts. */
const EMAIL_CODE_TTL_MS = 15 * 60 * 1000;
const EMAIL_CODE_MAX_ATTEMPTS = 5;

/** The outstanding sign-in email of an address (its latest email/start), as emailauth keeps it. */
interface EmailCode {
  next: string;
  expiresAt: number;
  attempts: number;
}
const emailCodes = new Map<string, EmailCode>();

/** A bare address, trimmed and lower-cased (identity.NormalizeEmail), or null. */
function normalizeEmail(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const s = value.trim();
  if (s.length < 3 || s.length > 254 || /\s/.test(s)) return null;
  const at = s.lastIndexOf("@");
  const domain = s.slice(at + 1);
  if (at < 1 || !domain.includes(".") || domain.startsWith(".") || domain.endsWith(".")) return null;
  return s.toLowerCase();
}

/** The typed code without spaces and hyphens (emailauth.ParseCode), or null when malformed. */
function parseEmailCode(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 64) return null;
  const digits = value.replace(/[ \t-]/g, "");
  return /^[0-9]{6}$/.test(digits) ? digits : null;
}

function base32Decode(input: string): Buffer {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of input.toUpperCase().replace(/=+$/, "")) {
    const i = alphabet.indexOf(ch);
    if (i < 0) throw new Error("bad base32");
    value = (value << 5) | i;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** RFC 6238 TOTP (SHA-1, 6 digits, 30 s), like internal/identity/twofactor. */
function totp(secret: Buffer, step: number): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const mac = createHmac("sha1", secret).update(counter).digest();
  const off = mac[mac.length - 1] & 0x0f;
  const n = (mac.readUInt32BE(off) & 0x7fffffff) % 1_000_000;
  return String(n).padStart(6, "0");
}

/** Accepts the current step and one either side, as identity does. */
function totpValid(secret: Buffer, code: string): boolean {
  const step = Math.floor(Date.now() / 30_000);
  return [-1, 0, 1].some((d) => totp(secret, step + d) === code);
}

const normalizeBackup = (code: string) => code.toLowerCase().replace(/[-\s]/g, "");

function base32Encode(buf: Buffer): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += alphabet[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += alphabet[(value << (5 - bits)) & 31];
  return out;
}

/** Ten xxxx-xxxx codes over lowercase base32, like twofactor.NewBackupCodes. */
function newBackupCodes(): string[] {
  const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
  return Array.from({ length: 10 }, () => {
    const raw = [...randomBytes(8)].map((b) => alphabet[b & 31]).join("");
    return `${raw.slice(0, 4)}-${raw.slice(4)}`;
  });
}

/** Same rules as identity.SafeNext: "" means "/", else one leading "/" and no backslash/control. */
function safeNext(next: string): string | null {
  if (next === "") return "/";
  if (next.length > 2048 || !next.startsWith("/") || next.startsWith("//")) return null;
  for (const ch of next) {
    const c = ch.charCodeAt(0);
    if (c < 0x20 || c === 0x7f || ch === "\\") return null;
  }
  return next;
}

interface FakeSession {
  id: string;
  /** The access token of the browser holding this session; null for the seeded other devices. */
  access: string | null;
  device_label: string;
  user_agent: string;
  ip: string | null;
  amr: string[];
  created_at: string;
  last_seen_at: string;
  expires_at: string;
}

/** Sessions per fake user, and the user each access token belongs to. */
const sessionsByUser = new Map<string, FakeSession[]>();
const userByAccess = new Map<string, string>();

const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

/** A new user signed in on this browser plus two older devices (documentation IPs). */
function seedSessions(user: string, access: string) {
  const expires = new Date(Date.now() + 30 * 24 * 3600_000).toISOString();
  const s = (holder: string | null, device: string, ip: string | null, amr: string[], created: number, seen: number): FakeSession => ({
    id: randomUUID(),
    access: holder,
    device_label: device,
    user_agent: `${device} (fake)`,
    ip,
    amr,
    created_at: ago(created),
    last_seen_at: ago(seen),
    expires_at: expires,
  });
  sessionsByUser.set(user, [
    s(null, "Firefox on Windows", "198.51.100.23", ["google"], 9 * 24 * 60, 3 * 24 * 60),
    s(access, "Chrome on macOS", "203.0.113.7", ["email"], 0, 0),
    s(null, "Safari on iOS", null, ["passkey", "totp"], 2 * 24 * 60, 45),
  ]);
  userByAccess.set(access, user);
}

/** A stored passkey, as `GET /users/me/passkeys` lists it, plus its credential id. */
interface FakePasskey {
  id: string;
  credential_id: string;
  name: string;
  aaguid: string;
  authenticator: string;
  transports: string[];
  backup_eligible: boolean;
  backup_state: boolean;
  created_at: string;
  last_used_at: string | null;
}

/** User id → passkeys, oldest first. */
const passkeys = new Map<string, FakePasskey[]>();
/** Registration challenges: challenge id → user and challenge (once, like identity). */
const registrations = new Map<string, { user: string; challenge: string }>();
const ZERO_AAGUID = "00000000-0000-0000-0000-000000000000";

const listed = ({ credential_id: _, ...p }: FakePasskey) => p;

function seedPasskey(input: Record<string, unknown>): FakePasskey {
  return {
    id: randomUUID(),
    credential_id: token(),
    name: String(input.name ?? "Passkey"),
    aaguid: ZERO_AAGUID,
    authenticator: String(input.authenticator ?? ""),
    transports: Array.isArray(input.transports) ? input.transports.map(String) : ["internal"],
    backup_eligible: input.backup_state === true,
    backup_state: input.backup_state === true,
    created_at: String(input.created_at ?? new Date().toISOString()),
    last_used_at: typeof input.last_used_at === "string" ? input.last_used_at : null,
  };
}

type Role = "owner" | "admin" | "member" | "viewer";
const ROLES = new Set<Role>(["owner", "admin", "member", "viewer"]);

interface FakeMember {
  user: { id: string; email: string; name: string; avatar_url: string };
  role: Role;
  joined_at: string;
  last_login_at: string | null;
}

/** Each fake user's own copy of the acme organization's members, so tests never share state. */
const membersByUser = new Map<string, FakeMember[]>();

/** The signed-in user plus one seeded member per role (no second owner when they are the owner). */
function seedMembers(id: string, role: Role) {
  const m = (uid: string, name: string, email: string, r: Role, days: number): FakeMember => ({
    user: { id: uid, email, name, avatar_url: "" },
    role: r,
    joined_at: ago(days * 24 * 60),
    last_login_at: null,
  });
  // The same ids as shop's access list (PEOPLE_IDS), so "Add people" (#807) grants the person listed there.
  const others = [
    m(PEOPLE_IDS.olive, "Olive Owner", "olive@example.com", "owner", 60),
    m(PEOPLE_IDS.ada, "Ada Admin", "ada@example.com", "admin", 20),
    m(PEOPLE_IDS.max, "Max Member", "max@example.com", "member", 10),
    m(PEOPLE_IDS.vera, "Vera Viewer", "vera@example.com", "viewer", 2),
  ].filter((o) => !(role === "owner" && o.role === "owner"));
  const all = [m(id, "Fake User", "you@example.com", role, 30), ...others];
  membersByUser.set(id, all.sort((a, b) => a.joined_at.localeCompare(b.joined_at)));
}

interface FakeInvitation {
  id: string;
  email: string;
  role: Exclude<Role, "owner">;
  created_at: string;
  expires_at: string;
  resent_at: string | null;
  invited_by?: { id: string; email: string; name: string };
}

/** Each fake user's own pending invitations to acme. */
const invitationsByUser = new Map<string, FakeInvitation[]>();
const INVITE_TTL_MS = 7 * 24 * 3600_000;
const RESEND_COOLDOWN_MS = 5 * 60_000;

/** Three pending invitations: one just sent (in its cooldown), one from days ago, one expired. */
function seedInvitations(id: string) {
  const me = { id, email: "you@example.com", name: "Fake User" };
  const inv = (email: string, role: FakeInvitation["role"], minutes: number, by?: FakeInvitation["invited_by"]): FakeInvitation => ({
    id: randomUUID(),
    email,
    role,
    created_at: ago(minutes),
    expires_at: new Date(Date.now() - minutes * 60_000 + INVITE_TTL_MS).toISOString(),
    resent_at: null,
    invited_by: by,
  });
  invitationsByUser.set(id, [
    inv("new.hire@example.com", "member", 1, me),
    inv("grace@example.com", "admin", 2 * 24 * 60, { id: randomUUID(), email: "ada@example.com", name: "Ada Admin" }),
    inv("late@example.com", "viewer", 8 * 24 * 60),
  ]);
}

/** The user's current role in acme (it changes on a transfer). */
const roleOf = (id: string): Role => membersByUser.get(id)?.find((m) => m.user.id === id)?.role ?? "owner";

/** What `users/me/context` lists for the shop project, as SpiceDB would answer for `role`. */
function capabilitiesFor(role: Role): string[] {
  const all = ["project.read", "project.update", "project.delete", "api_keys.create", "api_keys.revoke", "capture.manage", "alerts.manage", "incidents.respond", "access.manage", "audit.read", "ai.content.read", "members.invite", "members.remove", "billing.manage"];
  if (role === "owner") return all;
  if (role === "admin") return all.filter((a) => a !== "project.delete" && a !== "billing.manage");
  if (role === "member") return ["project.read", "project.update", "api_keys.create", "api_keys.revoke", "incidents.respond"];
  return ["project.read"];
}

/** The effective project role `users/me/context` lists for a project with these actions. */
function projectRoleOf(actions: readonly string[]): "admin" | "editor" | "viewer" {
  if (actions.includes("access.manage")) return "admin";
  if (actions.includes("project.update")) return "editor";
  return "viewer";
}

/** A project API key as `GET /projects/{slug}/api-keys` lists it. */
interface FakeApiKey {
  id: string;
  name: string;
  prefix: string;
  scopes: string[];
  can_create_apps: boolean;
  app_ids: string[] | null;
  apps_seen: { app_id: string; slug: string; name: string; first_seen_at: string; last_seen_at: string }[];
  created_at: string;
  expires_at: string | null;
  last_used_at: string | null;
  revoked_at: string | null;
  created_by?: { id: string; name: string };
  environments: string[] | null;
  last_used_ip: string | null;
  last_used_sdk: string | null;
  rate_limit_per_minute: number | null;
  rotated_from: string | null;
  rotated_to: string | null;
}

/** The one project of the fake context. */
const PROJECT = "shop";
/** User id → their seeded actions on shop (absent: what their role allows). */
const capabilities = new Map<string, string[]>();
/** User id → shop's API keys as that user sees them, newest first. */
const apiKeys = new Map<string, FakeApiKey[]>();

/** Raw key → the project it was created on and its id, for the fake ingest edge (#334). */
const rawKeys = new Map<string, { project: string; id: string; user: string }>();
/** Project slug → what the fake edge stored for it: `ingest-status` reads it (#334). */
const ingested = new Map<string, { first_at: string; last_at: string; count: number }>();
/** Project slug → the request rows the fake edge stored, newest first: the query reads serve them (#335). */
const ingestedRows = new Map<
  string,
  {
    timestamp: string;
    method: string;
    path: string;
    raw_path: string;
    status_code: number;
    response_time_ms: number;
    environment: string;
    consumer_id: string;
    consumer_name: string;
    trace_id: string;
  }[]
>();
/** Projects whose query reads answer 503, set by `/__fake/query-down` (#335). */
const queryDown = new Set<string>();
/** An Issue as triaged so far: its status, who and when, and no Regression once someone acted. */
function triaged(i: { id: string } & Record<string, unknown>): { id: string } & Record<string, unknown> {
  const t = issueTriage.get(i.id);
  if (!t) return i;
  const { regressed_at: _gone, regressed_in_release: _goneRelease, ...rest } = i;
  return { ...rest, status: t.status, regressed: false, ...(t.status === "resolved" ? { resolved_at: t.at, resolved_by: t.by } : {}), ...(t.status === "ignored" ? { ignored_at: t.at, ignored_by: t.by } : {}) };
}
/** The 412 response Issue's server-caused state, as `PUT /projects/shop/issues/server-caused` set it (ticket 13); reset by `/__fake/sections`. */
let responseServerCaused: "suggested" | "confirmed" | "rejected" = "suggested";
/** Issue id → its triage, as `PUT /projects/shop/issues/{id}/status` set it (Incidents ticket 12); reset by `/__fake/sections`. */
const issueTriage = new Map<string, { status: string; by: string; at: string }>();
/** Target ("incident:<ref>" or "issue:<id>") → its external links (Incidents ticket 24); reset by `/__fake/sections`. */
const externalLinks = new Map<string, Record<string, unknown>[]>();
/** One link as the API stores it: GitHub issues and pull requests are recognised, other http(s) URLs are generic; null when the URL is neither. */
function newExternalLink(rawUrl: unknown, title: unknown): Record<string, unknown> | null {
  const raw = typeof rawUrl === "string" ? rawUrl.trim() : "";
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if ((u.protocol !== "http:" && u.protocol !== "https:") || !u.hostname) return null;
  const gh = /^\/([\w.-]+)\/([\w.-]+)\/(?:issues|pull)\/(\d+)\/?$/.exec(u.pathname);
  const github = (u.hostname === "github.com" || u.hostname === "www.github.com") && gh !== null;
  return {
    id: randomUUID(), provider: github ? "github" : "generic", external_id: github ? `${gh[1]}/${gh[2]}#${gh[3]}` : "", url: raw, title: String(title ?? "").trim(),
    remote_state: null, remote_state_reason: null, sync_state: null, last_synced_at: null, created_at: new Date().toISOString(),
  };
}
/** The external links API of one target: list, add and remove, with the API's access rules (anyone reads, respond_incidents changes). */
async function fakeExternalLinks(req: IncomingMessage, res: ServerResponse, user: string, target: string, link: string | undefined, onChange?: (kind: "link_added" | "link_removed", l: Record<string, unknown>) => void) {
  const list = externalLinks.get(target) ?? [];
  if (req.method === "GET" && link === undefined) return send(res, 200, { links: list });
  if (!capabilitiesOf(user).includes("incidents.respond")) return problem(res, 403, "forbidden");
  if (req.method === "POST" && link === undefined) {
    const body = await readBody(req);
    const added = newExternalLink(body.url, body.title);
    if (!added) return problem(res, 422, "invalid_request");
    externalLinks.set(target, [...list, added]);
    onChange?.("link_added", added);
    return send(res, 200, { links: externalLinks.get(target) });
  }
  if (req.method === "DELETE" && link !== undefined) {
    const found = list.find((l) => l.id === link);
    if (!found) return problem(res, 404, "not_found");
    externalLinks.set(target, list.filter((l) => l !== found));
    onChange?.("link_removed", found);
    return send(res, 200, { links: externalLinks.get(target) });
  }
  return problem(res, 405, "method_not_allowed");
}
/** The released sections (`sections.*` on a real server), as `/__fake/sections` set them. */
const SECTION_NAMES = ["incidents", "errors", "notification_channels", "detectors"] as const;
let sections: Record<(typeof SECTION_NAMES)[number], boolean> = { incidents: false, errors: false, notification_channels: false, detectors: false };
/** Projects whose `GET /requests/facets` alone answers 503, set by `/__fake/facets-down` (#1052). */
const facetsDown = new Set<string>();
/** Projects whose `GET /requests/timeline` alone answers 503, set by `/__fake/timeline-down` (#587). */
const timelineDown = new Set<string>();
/** Project slug → the rows `GET /api/v1/requests` answers instead, as seeded by `/__fake/requests` (#585). */
const requestsSeed = new Map<string, Record<string, unknown>[]>();
/** Project slug → the deploys `GET /deploys/changes` answers, as seeded by `/__fake/deploys` (#597). */
const deployChanges = new Map<string, Record<string, unknown>[]>();
/** Project slug → environment ("" for all) → what the traffic reads answer (#592), as seeded by `/__fake/traffic`. */
type TrafficSeed = { summary: Record<string, unknown>; points: unknown[]; endpoints: unknown[]; bucket_seconds?: number };
const trafficSeed = new Map<string, Record<string, TrafficSeed>>();

/**
 * A traffic seed narrowed to `?app=`, `?method=` and `?path=`, as the query role filters: the
 * endpoints that match, a summary summed from them, and each time bucket scaled by their share of
 * the requests (the seed has no per-endpoint series). Unfiltered, the seed as it is.
 */
function narrowTraffic(seed: TrafficSeed | undefined, params: URLSearchParams): TrafficSeed | undefined {
  const app = params.get("app") ?? "";
  const method = (params.get("method") ?? "").toUpperCase();
  const route = params.get("path") ?? "";
  const consumer = params.get("consumer") ?? "";
  const status = (params.get("status") ?? "").toLowerCase();
  if (!seed || (!app && !method && !route && !consumer && !status)) return seed;
  const all = (seed.endpoints ?? []) as Record<string, unknown>[];
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  // `?consumer=`: the seed has no consumers, so a consumer is a stable made-up slice: about two
  // thirds of the routes, each at 5–25% of its requests, picked from a hash of the id and route.
  const hash = (t: string) => [...t].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7);
  const slice = (e: Record<string, unknown>): Record<string, unknown> | null => {
    if (!consumer) return e;
    const h = hash(`${consumer} ${String(e.method)} ${String(e.path)}`);
    if (h % 3 === 0) return null;
    const f = 0.05 + (h % 21) / 100;
    const n = (k: string) => Math.round(num(e[k]) * f);
    return { ...e, requests: Math.max(1, n("requests")), client_errors: n("client_errors"), server_errors: n("server_errors"), total_time_ms: num(e.total_time_ms) * f };
  };
  // `?status=`: the seed only splits requests into under 400, 4xx and 5xx, so a class takes its
  // part, and one code a steady share of its class (most of 2xx is 200, a third of 4xx is 404…).
  const CODE_SHARE: Record<string, number> = { "200": 0.8, "201": 0.1, "204": 0.06, "301": 0.04, "400": 0.2, "401": 0.15, "404": 0.35, "422": 0.3, "500": 0.5, "502": 0.3, "503": 0.2 };
  const byStatus = (e: Record<string, unknown>): Record<string, unknown> | null => {
    if (!status) return e;
    const ok = Math.max(0, num(e.requests) - num(e.client_errors) - num(e.server_errors));
    let client = 0;
    let server = 0;
    let fine = 0;
    for (const t of status.split(",")) {
      const cls = t[0];
      const part = /^[1-5]xx$/.test(t) ? 1 : (CODE_SHARE[t] ?? 0.05);
      if (cls === "4") client += num(e.client_errors) * part;
      else if (cls === "5") server += num(e.server_errors) * part;
      else if (cls === "2") fine += ok * (t === "2xx" ? 0.96 : part);
      else if (cls === "3") fine += ok * (t === "3xx" ? 0.04 : part);
    }
    const requests = Math.round(client + server + fine);
    if (requests === 0) return null;
    const f = requests / Math.max(1, num(e.requests));
    return { ...e, requests, client_errors: Math.round(client), server_errors: Math.round(server), total_time_ms: num(e.total_time_ms) * f };
  };
  const rows = all
    .filter((e) => (!app || e.app_id === app) && (!method || String(e.method).toUpperCase() === method) && (!route || e.path === route))
    .flatMap((e) => {
      const r = slice(e);
      const s2 = r ? byStatus(r) : null;
      return s2 ? [s2] : [];
    });
  const total = all.reduce((n, e) => n + num(e.requests), 0);
  const requests = rows.reduce((n, e) => n + num(e.requests), 0);
  const share = total > 0 ? requests / total : 0;
  const sum = (k: string) => rows.reduce((n, e) => n + num(e[k]), 0);
  // Percentiles of the narrowed set: the request-weighted mean of the rows' (close enough for a fake).
  const weighted = (k: string) => (requests > 0 ? Math.round(rows.reduce((n, e) => n + num(e[k]) * num(e.requests), 0) / requests) : 0);
  const client_errors = sum("client_errors");
  const server_errors = sum("server_errors");
  const base = seed.summary ?? {};
  const summary: Record<string, unknown> = {
    ...base,
    requests,
    client_errors,
    server_errors,
    error_rate: requests > 0 ? (client_errors + server_errors) / requests : 0,
    p50_ms: weighted("p50_ms"),
    p95_ms: weighted("p95_ms"),
    p99_ms: Math.max(weighted("p95_ms"), Math.round(num(base.p99_ms) * share)),
    requests_per_minute: num(base.requests_per_minute) * share,
    current_per_minute: Math.round(num(base.current_per_minute) * share),
    apdex: requests > 0 ? Math.round((rows.reduce((n, e) => n + num(e.apdex) * num(e.requests), 0) / requests) * 100) / 100 : null,
  };
  delete summary.previous;
  // Each bucket keeps the narrowed rows' share of each class (under 400, 4xx, 5xx), so a status
  // filter draws its own colours, not the whole mix scaled down.
  const okOf = (e: Record<string, unknown>) => Math.max(0, num(e.requests) - num(e.client_errors) - num(e.server_errors));
  const part = (k: (e: Record<string, unknown>) => number) => {
    const whole = all.reduce((n, e) => n + k(e), 0);
    return whole > 0 ? rows.reduce((n, e) => n + k(e), 0) / whole : 0;
  };
  const okShare = part(okOf);
  const ceShare = part((e) => num(e.client_errors));
  const seShare = part((e) => num(e.server_errors));
  const points = ((seed.points ?? []) as Record<string, unknown>[]).map((pt) => {
    const ok = Math.round(okOf(pt) * okShare);
    const ce = Math.round(num(pt.client_errors) * ceShare);
    const se = Math.round(num(pt.server_errors) * seShare);
    return { ...pt, requests: ok + ce + se, client_errors: ce, server_errors: se };
  });
  return { summary, points, endpoints: rows };
}
/** The query role's bar widths (timelineStep, at most 100 bars), never finer than its 1m rollup. */
const CHART_STEPS = [60, 120, 300, 600, 900, 1800, 3600, 7200, 10800, 21600, 43200, 86400];

/**
 * A traffic seed narrowed to a picked window (`?from=&to=`), as the query role reads one: the
 * seed's buckets inside it, re-cut to the width the API draws that span with (chartWindow: finer
 * buckets share each seeded one with a steady wobble), and the summary and endpoints scaled by the
 * window's share of the requests. Without a window, the seed as it is.
 */
function narrowWindow(seed: TrafficSeed | undefined, params: URLSearchParams): TrafficSeed | undefined {
  const from = Date.parse(params.get("from") ?? "");
  const to = Date.parse(params.get("to") ?? "");
  if (!seed || !Number.isFinite(from) || !Number.isFinite(to) || from >= to) return seed;
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  const pts = (seed.points ?? []) as Record<string, unknown>[];
  const width = pts.length > 1 ? (Date.parse(String(pts[1].ts)) - Date.parse(String(pts[0].ts))) / 1000 : 900;
  const step = CHART_STEPS.find((s) => (to - from) / 1000 <= s * 100) ?? 86400;
  const start = Math.floor(from / 1000 / step) * step * 1000;
  const end = Math.ceil(to / 1000 / step) * step * 1000;
  const out: Record<string, unknown>[] = [];
  const keys = ["requests", "client_errors", "server_errors"] as const;
  for (let t = start; t < end; t += step * 1000) {
    const bar: Record<string, unknown> = { ts: new Date(t).toISOString().replace(".000Z", "Z"), requests: 0, client_errors: 0, server_errors: 0, p95_ms: 0 };
    let p95 = 0;
    for (const p of pts) {
      const ps = Date.parse(String(p.ts));
      const overlap = Math.min(ps + width * 1000, t + step * 1000) - Math.max(ps, t);
      if (overlap <= 0) continue;
      // The seeded bucket's share of this bar, with a steady wobble when the bar is finer.
      const wobble = step < width ? 0.75 + ((Math.floor(t / 60000) * 7919) % 50) / 100 : 1;
      const f = (overlap / (width * 1000)) * wobble;
      for (const k of keys) bar[k] = num(bar[k]) + num(p[k]) * f;
      p95 = Math.max(p95, num(p.p95_ms));
    }
    for (const k of keys) bar[k] = Math.round(num(bar[k]));
    bar.p95_ms = p95;
    out.push(bar);
  }
  const inWindow = out.reduce((n, b) => n + num(b.requests), 0);
  const all = pts.reduce((n, p) => n + num(p.requests), 0);
  const share = all > 0 ? inWindow / all : 0;
  const scale = (e: Record<string, unknown>) => ({
    ...e,
    requests: Math.round(num(e.requests) * share),
    client_errors: Math.round(num(e.client_errors) * share),
    server_errors: Math.round(num(e.server_errors) * share),
    ...(e.total_time_ms !== undefined ? { total_time_ms: num(e.total_time_ms) * share } : {}),
  });
  const endpoints = ((seed.endpoints ?? []) as Record<string, unknown>[]).map(scale).filter((e) => num(e.requests) > 0);
  const b = seed.summary ?? {};
  const requests = out.reduce((n, x) => n + num(x.requests), 0);
  const ce = out.reduce((n, x) => n + num(x.client_errors), 0);
  const se = out.reduce((n, x) => n + num(x.server_errors), 0);
  const summary = { ...b, requests, client_errors: ce, server_errors: se, error_rate: requests > 0 ? (ce + se) / requests : 0, requests_per_minute: requests / ((to - from) / 60000) };
  delete (summary as Record<string, unknown>).previous;
  return { summary, points: out, endpoints, bucket_seconds: step };
}

/** "<project> <METHOD> <path>" → tab → what that endpoint read answers (#593), as seeded by `/__fake/endpoint`. */
const endpointSeed = new Map<string, Record<string, unknown>>();
/** Every endpoint read since the last seed, oldest first (#593). */
const endpointReads: { tab: string; method: string; path: string; query: Record<string, string> }[] = [];
/** "<app id> <METHOD> <path>" → the saved settings of that endpoint (#593). */
const endpointSettings = new Map<string, Record<string, unknown>>();
/** Project slug → the response-time report and raw response times of `/traffic/latency` (#595). */
const performanceSeed = new Map<
  string,
  { latency: Record<string, unknown>; samples: number[]; endpoints?: unknown[]; slowest?: unknown[]; down: boolean; slowestDown?: boolean }
>();
/** App id → its saved response time threshold in ms (#595); absent means the default. */
const appThresholds = new Map<string, number>();
/** An error row the errors dashboard reads count (#594): `count` responses in bucket `bucket`. */
type ErrorRow = {
  method: string;
  path: string;
  status_code: number;
  bucket: number;
  count: number;
  consumer_id?: string;
  consumer_name?: string;
  validation_errors?: number;
  exceptions?: number;
};
/** Project slug → what the errors dashboard reads count (#594), as seeded by `/__fake/errors`. */
const errorsSeed = new Map<string, { buckets: string[]; requests: number[]; rows: ErrorRow[]; down: boolean; previous?: unknown }>();

/** Forgets the saved settings of one endpoint in every app. */
function forgetSettings(method: string, path: string) {
  for (const key of [...endpointSettings.keys()]) {
    const [, m, ...rest] = key.split(" ");
    if (m === method && rest.join(" ") === path) endpointSettings.delete(key);
  }
}

/** Whether an endpoint's saved settings in any app mark `code` as expected (#593, #594). */
function expectedFor(method: string, path: string, code: number): boolean {
  for (const [key, saved] of endpointSettings) {
    const [, m, ...rest] = key.split(" ");
    if (m === method && rest.join(" ") === path && ((saved.expected_status_codes as number[] | undefined) ?? []).includes(code)) return true;
  }
  return false;
}
/** Project slug → what the consumers reads answer (#596), as seeded by `/__fake/consumers`. */
const consumersSeed = new Map<
  string,
  {
    summary: unknown;
    points: unknown[];
    consumers: Record<string, unknown>[];
    details: Record<string, Record<string, unknown>>;
    /** `GET /anonymous-callers` (#989): {totals, callers}. */
    anonymous?: { totals: Record<string, number>; callers: unknown[] };
    /** The list's AI spend total (ADR 0011); rows carry their own `ai`. */
    ai_totals?: unknown;
  }
>();
/** shop's AI price overrides (P9.1), as saved or seeded by `/__fake/price-overrides`. */
// biome-ignore lint/suspicious/noExplicitAny: the fake keeps overrides as the API answers them.
let priceOverrides: Record<string, any>[] = [];
/** A few list prices for `GET /projects/shop/ai/price-catalog` (USD per million tokens). */
const PRICE_CATALOG = [
  { provider: "anthropic", model: "claude-sonnet-4-5", operation: "chat", standard: { input: 3, cache_read: 0.3, cache_write_5m: 3.75, output: 15 }, service_tiers: ["batch"], context_tiers: ["above_200k"] },
  { provider: "anthropic", model: "claude-haiku-4-5", operation: "chat", standard: { input: 1, cache_read: 0.1, output: 5 }, service_tiers: ["batch"], context_tiers: [] },
  { provider: "openai", model: "gpt-4o", operation: "chat", standard: { input: 2.5, cache_read: 1.25, output: 10 }, service_tiers: ["batch", "priority"], context_tiers: [] },
  { provider: "openai", model: "gpt-4o-mini", operation: "chat", standard: { input: 0.15, cache_read: 0.075, output: 0.6 }, service_tiers: ["batch"], context_tiers: [] },
  { provider: "openai", model: "text-embedding-3-small", operation: "embeddings", standard: { input: 0.02 }, service_tiers: [], context_tiers: [] },
  { provider: "gemini", model: "gemini-2.5-flash", operation: "chat", standard: { input: 0.3, output: 2.5 }, service_tiers: [], context_tiers: [] },
];
/** Project slug → `GET /ai/overview`'s answer (ADR 0011), as seeded by `/__fake/ai`. */
const aiSeed = new Map<string, Record<string, unknown>>();
/** Project slug → `GET /ai/calls` rows (each may carry `request_id` for its detail) and `GET /ai/models` rows. */
const aiCallsSeed = new Map<string, Record<string, unknown>[]>();
const aiModelsSeed = new Map<string, unknown[]>();
/** Project slug → `GET /ai/tools-agents`'s agents and tools. */
const aiToolsAgentsSeed = new Map<string, { agents: unknown[]; tools: unknown[] }>();
/** Project slug → `GET /ai/sessions` rows, and `GET /ai/sessions/{key}` threads by key. */
const aiSessionsSeed = new Map<string, Record<string, unknown>[]>();
const aiThreadsSeed = new Map<string, Record<string, unknown>>();
/** Whether shop stores LLM call prompts and replies (`/projects/shop/ai-content`, P8.3). */
let shopStoresAiContent = true;
/** shop's apps (#598), their saved capture policies and what their SDKs reported, by app id. */
const DEFAULT_APP: FakeApp = { id: "5d0c1b2a-3e4f-4a5b-8c6d-7e8f9a0b1c2d", slug: PROJECT, name: "Shop" };
/** An app of shop; the lifecycle fields (`GET /projects/shop/apps`) default to an active app a person added. */
interface FakeApp {
  id: string;
  slug: string;
  name: string;
  managed?: Record<string, unknown>;
}
let shopApps: FakeApp[] = [{ ...DEFAULT_APP }];
/** shop's environments as the context lists them, set by `/__fake/requests` {environments} (#975). */
let shopEnvironments: string[] = ["production"];
/** Records the ingest edge rejected for app names (`GET /projects/shop/app-rejections`), seeded by `/__fake/apps`. */
let appRejectionSeed: Record<string, unknown>[] = [];

/** shop's app as `GET /projects/shop/apps` lists it. The first app is the default unless a seed says otherwise. */
function managedApp(app: FakeApp, i: number): Record<string, unknown> {
  const anyDefault = shopApps.some((a) => a.managed?.is_default === true);
  return {
    id: app.id,
    slug: app.slug,
    name: app.name,
    state: "active",
    created_by: "dashboard",
    created_by_key_id: null,
    created_by_key_name: null,
    created_at: "2026-10-01T09:00:00Z",
    first_seen_at: null,
    last_seen_at: null,
    archived_at: null,
    deleted_at: null,
    restorable_until: null,
    acknowledged_at: null,
    new: false,
    is_default: !anyDefault && i === 0,
    merged_into: null,
    merged_into_slug: null,
    repository_url: null,
    path_from: "",
    path_to: "",
    ...app.managed,
  };
}
const isActive = (app: FakeApp) => (app.managed?.state ?? "active") === "active";
const capturePolicies = new Map<string, Record<string, unknown>>();
const appReports = new Map<string, Record<string, unknown>[]>();
/** Ingest health (#602): seeded edge counters per day, newest last ("off": 503), and SDK counters. */
const appIngest = new Map<string, Record<string, unknown>[] | "off">();
const appSdkStats = new Map<string, Record<string, unknown>>();
/** The Apps overview (#591): each app's SDK status and its traffic ({summary, points}), by app id. */
const appStatuses = new Map<string, Record<string, unknown>>();
const appTraffic = new Map<string, { summary?: Record<string, unknown>; points?: unknown[]; endpoints?: unknown[] }>();
/** App id → the deploys `GET /deploys/changes?app=` answers (#995), seeded by `/__fake/apps` {deploys}. */
const appDeploys = new Map<string, Record<string, unknown>[]>();
/** Project usage (#819): the install's ingest quota, seeded by `/__fake/apps` {quota}; `usage: "error"` answers 500. */
let usageQuota = { records_per_minute: 0, bytes_per_day: 0 };
let usageError = false;

// Runtime resources (M7, #1127): seeded per app by `/__fake/apps` {resources: scenario}. A scenario
// is a set of fake SDK processes with their identity, lifetime and resource curves; the status read
// lists them as instances (identity, latest snapshot, 60 one-minute sparkline points, request stats,
// signals), `GET /apps/{id}/resources` aggregates their curves per bucket (container metrics once per
// container, process metrics over processes; gaps as nulls) and `GET /apps/{id}/instance-events`
// lists the restarts and OOM kills their ends imply. Scenarios:
//   k8s-python  4 gunicorn workers in 2 Kubernetes pods: one leaking ~+40 MB/h, the other pod
//               OOMKilled 3 h ago and restarted (2 ended + 2 new workers, one noisy), one Lambda
//               instance (CPU hidden) and one old-SDK instance (resources: null); a heartbeat gap
//   node        3 Node.js processes on ECS (event loop, ELU, V8 heap, GC, pg pool)
//   java        2 JVM pods (sawtooth heap, GC pause, threads, HikariCP)
//   old-sdk     2 instances on an SDK without resources
//   serverless  3 Lambda instances
//   fresh       2 instances started seconds ago: resources reported, no samples in the series yet
const MiB = 1024 * 1024;
const MIN = 60_000;
const HOUR = 60 * MIN;
interface FakeProc {
  id: string;
  env: string;
  sdk: [string, string, string];
  runtime: string;
  release: string;
  commit: string;
  pid: number;
  hostname: string;
  hostname_guess?: boolean;
  container_id: string;
  pod_name: string;
  pod_uid: string;
  namespace: string;
  node_name: string;
  platform: string;
  region: string;
  /** ms before the seed time the process started, and ended (null while running). */
  start: number;
  end: number | null;
  ended_reason: string;
  /** False for an SDK too old to sample. */
  resources: boolean;
  limit_source: string;
  cpuLimit: number | null;
  memLimit: number | null;
  /** Cores used at time t (ms since its start). */
  cpu: (age: number, k: number) => number;
  rss: (age: number, k: number) => number;
  rt?: (age: number, k: number) => Partial<Record<string, number>>;
  req: { rpm: number; p95_ms: number; error_pct: number } | null;
  signals?: { kind: string; metric: string; value: number; detail: string }[];
  /** Windows (ms before the seed time, [from, to]) with no heartbeat. */
  gaps?: [number, number][];
}
interface ResourcesSeed {
  at: number;
  procs: FakeProc[];
}
const appResourceSeeds = new Map<string, ResourcesSeed>();

/** Deterministic noise in [0, 1) for a process and a sample. */
function noise(seed: string, k: number): number {
  let h = 0;
  for (const c of seed) h = (h * 31 + c.charCodeAt(0)) | 0;
  const x = Math.sin(h * 0.0001 + k * 12.9898) * 43758.5453;
  return x - Math.floor(x);
}

function resourceScenario(name: string): FakeProc[] {
  const base = {
    env: "production",
    sdk: ["apilenss", "0.5.0", "0.5.0"] as [string, string, string],
    runtime: "python 3.12.7",
    release: "2026.11.25-2",
    commit: "3f9a2c1d8e",
    hostname_guess: false,
    pod_uid: "",
    namespace: "",
    node_name: "",
    region: "europe-west1",
    end: null,
    ended_reason: "",
    resources: true,
    limit_source: "cgroup_v2",
    cpuLimit: 1,
    memLimit: 1024 * MiB,
    req: null,
    gaps: [] as [number, number][],
  };
  const k8s = (pod: string, node: string, uid: string) => ({
    platform: "k8s",
    pod_name: pod,
    hostname: pod,
    namespace: "shop",
    node_name: node,
    pod_uid: uid,
    container_id: `containerd://${uid.replace(/-/g, "").slice(0, 12)}9e1f4b7c2a`,
  });
  const worker = (cpu: number, rss: number) => ({
    cpu: (_age: number, k: number) => cpu * (0.75 + 0.5 * noise(String(cpu), k)) * (1 + 0.35 * Math.sin(k / 9)),
    rss: (_age: number, k: number) => rss * MiB + 6 * MiB * noise(String(rss), k),
    rt: (_a: number, k: number) => ({ gc_pause: 2 + 3 * noise("gc", Math.floor(k / 4)) + 1.5 * noise("gc2", k), threads: 6 + (noise("th", Math.floor(k / 30)) > 0.7 ? 1 : 0), pool_used: 2 + Math.round(3 * noise("pool", Math.floor(k / 3))) }),
  });
  const gap: [number, number] = [2 * HOUR + 12 * MIN, 2 * HOUR];
  switch (name) {
    case "k8s-python": {
      const a = k8s("checkout-api-7d9f8b6c4-x2k4p", "gke-shop-pool-a-1c2d", "5b1e2f3a-9c8d-4e7f-a6b5-1d2c3b4a5f60");
      const b = k8s("checkout-api-7d9f8b6c4-m8q2z", "gke-shop-pool-a-7e8f", "8a7b6c5d-4e3f-4a2b-9c1d-0e9f8a7b6c5d");
      return [
        { ...base, ...a, ...worker(0.18, 152), id: "gw-a1-5e1c", pid: 8, start: 5 * HOUR, req: { rpm: 212, p95_ms: 184, error_pct: 0.4 }, gaps: [gap] },
        {
          ...base,
          ...a,
          ...worker(0.2, 150),
          id: "gw-a2-91d4",
          pid: 9,
          start: 5 * HOUR,
          // Leaks ~40 MB an hour since it started.
          rss: (age: number, k: number) => 150 * MiB + (age / HOUR) * 40 * MiB + 5 * MiB * noise("leak", k),
          req: { rpm: 205, p95_ms: 197, error_pct: 0.5 },
          signals: [{ kind: "leak", metric: "mem_rss", value: 40.3, detail: "RSS grew 40 MB/h over the last 5 h (R² 0.97); at this rate it reaches the 1 GiB limit in about 13 h." }],
          gaps: [gap],
        },
        // Pod B's first workers: OOMKilled 3 h ago after a memory spike, then restarted.
        {
          ...base,
          ...b,
          ...worker(0.22, 160),
          rss: (age: number, k: number) => 160 * MiB + Math.max(0, age - HOUR) ** 2 / HOUR ** 2 * 420 * MiB + 4 * MiB * noise("spike", k),
          id: "gw-b1-0a7e",
          pid: 8,
          start: 5 * HOUR,
          end: 3 * HOUR,
          ended_reason: "oom",
          req: null,
        },
        {
          ...base,
          ...b,
          ...worker(0.21, 158),
          rss: (age: number, k: number) => 158 * MiB + Math.max(0, age - HOUR) ** 2 / HOUR ** 2 * 400 * MiB + 4 * MiB * noise("spike2", k),
          id: "gw-b2-c33f",
          pid: 9,
          start: 5 * HOUR,
          end: 3 * HOUR,
          ended_reason: "oom",
          req: null,
        },
        { ...base, ...b, ...worker(0.19, 148), id: "gw-b3-77a0", pid: 8, start: 3 * HOUR - 40_000, req: { rpm: 198, p95_ms: 176, error_pct: 0.3 } },
        {
          ...base,
          ...b,
          ...worker(0.46, 171),
          id: "gw-b4-e5b2",
          pid: 9,
          start: 3 * HOUR - 40_000,
          req: { rpm: 207, p95_ms: 412, error_pct: 1.9 },
          signals: [{ kind: "noisy", metric: "cpu_pct", value: 46, detail: "CPU 46% over the last 15 min, 2.3× the production median of 20% across 3 peers." }],
        },
        {
          ...base,
          id: "lambda-3c9e7a",
          pid: 1,
          platform: "lambda",
          region: "eu-west-1",
          hostname: "169.254.76.1",
          hostname_guess: true,
          pod_name: "",
          container_id: "",
          limit_source: "none",
          cpuLimit: null,
          memLimit: 512 * MiB,
          start: 52 * MIN,
          cpu: () => 0,
          rss: (_a: number, k: number) => 96 * MiB + 8 * MiB * noise("lambda", k),
          req: { rpm: 14, p95_ms: 238, error_pct: 0 },
        },
        {
          ...base,
          id: "legacy-0f2b",
          env: "staging",
          sdk: ["apilenss", "0.3.0", "0.5.0"],
          runtime: "python 3.11.9",
          release: "2026.10.30-1",
          pid: 4211,
          platform: "",
          hostname: "",
          pod_name: "",
          container_id: "",
          region: "",
          resources: false,
          start: 9 * 24 * HOUR,
          cpu: () => 0,
          rss: () => 0,
          req: null,
        },
      ];
    }
    case "node": {
      const node = (id: string, task: string, cpu: number, heap: number) => ({
        ...base,
        id,
        sdk: ["apilens-js-sdk", "0.5.0", "0.5.0"] as [string, string, string],
        runtime: "node 22.11.0",
        platform: "ecs",
        region: "us-east-1",
        hostname: `ip-10-0-${task}.ec2.internal`,
        container_id: `ecs-${task}-catalog-a1b2c3`,
        pod_name: "",
        limit_source: "ecs",
        cpuLimit: 0.5,
        memLimit: 768 * MiB,
        pid: 1,
        start: 20 * HOUR,
        cpu: (_a: number, k: number) => cpu * (0.7 + 0.6 * noise(id, k)),
        rss: (_a: number, k: number) => (heap + 70) * MiB + 10 * MiB * noise(id, k),
        rt: (_a: number, k: number) => ({
          event_loop_p99: 12 + 30 * noise(`${id}el`, k) ** 3,
          elu: 0.18 + 0.25 * noise(`${id}elu`, k),
          heap_used: heap * MiB + 40 * MiB * ((k % 12) / 12),
          gc_pause: 1.5 + 4 * noise(`${id}gc`, k),
          pool_used: 3 + Math.round(5 * noise(`${id}pg`, k)),
        }),
        req: { rpm: 330, p95_ms: 96, error_pct: 0.2 },
      });
      return [node("node-1a2b", "12-34", 0.21, 140), node("node-3c4d", "12-87", 0.24, 152), node("node-5e6f", "13-02", 0.19, 136)];
    }
    case "java": {
      const jvm = (id: string, pod: string, uid: string) => ({
        ...base,
        ...k8s(pod, "gke-shop-pool-b-4a5b", uid),
        id,
        sdk: ["apilens-java-sdk", "0.2.0", "0.2.0"] as [string, string, string],
        runtime: "java 21.0.5",
        cpuLimit: 2,
        memLimit: 2048 * MiB,
        pid: 1,
        start: 30 * HOUR,
        cpu: (_a: number, k: number) => 0.6 * (0.7 + 0.6 * noise(id, k)),
        rss: (_a: number, k: number) => 900 * MiB + 30 * MiB * noise(id, k),
        rt: (_a: number, k: number) => ({
          heap_used: (280 + 220 * ((k % 16) / 16)) * MiB,
          gc_pause: 4 + 14 * noise(`${id}gc`, k) ** 2,
          threads: 48 + Math.round(6 * noise(`${id}th`, k)),
          pool_used: 4 + Math.round(6 * noise(`${id}hk`, k)),
        }),
        req: { rpm: 410, p95_ms: 132, error_pct: 0.3 },
      });
      return [jvm("jvm-7f1a", "orders-5c6d7e-q1w2e", "3c4d5e6f-7a8b-4c9d-8e0f-1a2b3c4d5e6f"), jvm("jvm-8b2c", "orders-5c6d7e-r3t4y", "4d5e6f7a-8b9c-4d0e-9f1a-2b3c4d5e6f7a")];
    }
    case "old-sdk":
      return ["old-1", "old-2"].map((id, i) => ({
        ...base,
        id,
        sdk: ["apilenss", "0.3.0", "0.5.0"] as [string, string, string],
        pid: 100 + i,
        platform: "",
        hostname: `web-${i + 1}`,
        pod_name: "",
        container_id: "",
        resources: false,
        start: 3 * 24 * HOUR,
        cpu: () => 0,
        rss: () => 0,
      }));
    case "serverless":
      return ["fn-1", "fn-2", "fn-3"].map((id, i) => ({
        ...base,
        id: `lambda-${id}`,
        platform: "lambda",
        region: "eu-west-1",
        hostname: `169.254.76.${i + 1}`,
        hostname_guess: true,
        pod_name: "",
        container_id: "",
        limit_source: "none",
        cpuLimit: null,
        memLimit: 512 * MiB,
        pid: 1,
        start: (40 + 15 * i) * MIN,
        cpu: () => 0,
        rss: (_a: number, k: number) => (90 + 10 * i) * MiB + 8 * MiB * noise(id, k),
        req: { rpm: 12 + i, p95_ms: 240, error_pct: 0 },
      }));
    case "fresh":
      return ["new-1", "new-2"].map((id, i) => ({
        ...base,
        ...k8s(`ledger-6b7c8d-${id}`, "gke-shop-pool-a-1c2d", `6b7c8d9e-0f1a-4b2c-8d3e-4f5a6b7c8d9${i}`),
        id,
        pid: 1,
        start: 20_000,
        // Started seconds ago: no sample has landed yet.
        gaps: [[30 * 24 * HOUR, -HOUR]] as [number, number][],
        cpu: () => 0.1,
        rss: () => 120 * MiB,
      }));
    default:
      return [];
  }
}

const isServerlessProc = (p: FakeProc) => p.platform === "lambda" || p.platform === "cloud_run";
/** Whether the process sent a heartbeat covering `t` (absolute ms). */
function procAlive(seed: ResourcesSeed, p: FakeProc, t: number): boolean {
  if (!p.resources) return false;
  if (t < seed.at - p.start || t > Date.now()) return false;
  if (p.end !== null && t > seed.at - p.end) return false;
  return !(p.gaps ?? []).some(([from, to]) => t >= seed.at - from && t < seed.at - to);
}
const procAge = (seed: ResourcesSeed, p: FakeProc, t: number) => t - (seed.at - p.start);
/** The sample index of `t`: one per minute, so curves are stable across reads. */
const sampleK = (t: number) => Math.floor(t / MIN);
const containerKey = (p: FakeProc) => p.container_id || `proc:${p.id}`;

/** A container's working set: its processes' RSS less what forked workers share, plus page cache. */
function containerValues(seed: ResourcesSeed, procs: FakeProc[], t: number) {
  const k = sampleK(t);
  const alive = procs.filter((p) => procAlive(seed, p, t));
  if (alive.length === 0) return null;
  const p0 = alive[0];
  const cores = alive.reduce((n, p) => n + p.cpu(procAge(seed, p, t), k), 0);
  const shared = alive.length > 1 ? 0.18 : 0;
  const ws = alive.reduce((n, p) => n + p.rss(procAge(seed, p, t), k) * (1 - shared), 0) + 28 * MiB;
  const lim = p0.cpuLimit;
  return {
    cpu_cores: isServerlessProc(p0) ? null : cores,
    cpu_pct: isServerlessProc(p0) ? null : lim ? (cores / lim) * 100 : (cores / 8) * 100,
    mem_working_set: ws,
    mem_pct: p0.memLimit ? (ws / p0.memLimit) * 100 : null,
    throttled_ratio: isServerlessProc(p0) || !lim ? null : Math.max(0, Math.min(1, (cores / lim - 0.45) * 0.25 + 0.01 * noise(p0.id, k))),
  };
}

function processValues(seed: ResourcesSeed, p: FakeProc, t: number): Record<string, number | null> | null {
  if (!procAlive(seed, p, t)) return null;
  const k = sampleK(t);
  const age = procAge(seed, p, t);
  const rss = p.rss(age, k);
  return { mem_rss: rss, mem_pss: rss * 0.82, ...(p.rt ? p.rt(age, k) : {}) };
}

const RESOURCE_UNIT: Record<string, string> = {
  cpu_pct: "percent",
  cpu_cores: "cores",
  mem_working_set: "bytes",
  mem_rss: "bytes",
  mem_pss: "bytes",
  mem_pct: "percent",
  throttled_ratio: "ratio",
  event_loop_p99: "ms",
  elu: "ratio",
  heap_used: "bytes",
  gc_pause: "ms",
  threads: "count",
  pool_used: "count",
};
const CONTAINER_METRICS = new Set(["cpu_pct", "cpu_cores", "mem_working_set", "mem_pct", "throttled_ratio"]);
const RESOURCE_BUCKET: Record<string, number> = { "1h": 60, "6h": 300, "24h": 900, "7d": 3600 };
const RESOURCE_SPAN: Record<string, number> = { "1h": HOUR, "6h": 6 * HOUR, "24h": 24 * HOUR, "7d": 7 * 24 * HOUR };

/** `GET /apps/{id}/resources`: the metric per bucket over the scope, avg/min/max over containers or processes. */
function resourceSeries(seed: ResourcesSeed | undefined, q: URLSearchParams): Record<string, unknown> | null {
  const metric = q.get("metric") ?? "";
  if (!(metric in RESOURCE_UNIT)) return null;
  const range = q.get("range") ?? "6h";
  const bs = RESOURCE_BUCKET[range] ?? 300;
  const span = RESOURCE_SPAN[range] ?? 6 * HOUR;
  const env = q.get("environment") ?? q.get("env") ?? "";
  const instance = q.get("instance") ?? "";
  const container = q.get("container") ?? "";
  const now = Date.now();
  const start = Math.floor((now - span) / (bs * 1000)) * bs * 1000 + bs * 1000;
  const procs = (seed?.procs ?? []).filter((p) => (!env || p.env === env) && (!instance || p.id === instance) && (!container || p.container_id === container));
  const container_ = CONTAINER_METRICS.has(metric);
  // An instance filter on a container metric reads its whole container.
  const scopeProcs = container_ && instance ? (seed?.procs ?? []).filter((p) => procs.some((x) => containerKey(x) === containerKey(p))) : procs;
  const groups = new Map<string, FakeProc[]>();
  for (const p of scopeProcs) groups.set(containerKey(p), [...(groups.get(containerKey(p)) ?? []), p]);
  const points: Record<string, unknown>[] = [];
  for (let t = start; t <= now; t += bs * 1000) {
    // Up to four samples a bucket, so short spikes and gaps still show.
    const samples = [0.125, 0.375, 0.625, 0.875].map((f) => t + f * bs * 1000).filter((s) => s <= now);
    const vals: number[] = [];
    let n = 0;
    for (const s of samples) {
      let any = 0;
      if (container_) {
        for (const g of groups.values()) {
          const v = containerValues(seed as ResourcesSeed, g, s)?.[metric as "cpu_pct"];
          if (v !== null && v !== undefined) {
            vals.push(v);
            any++;
          }
        }
      } else {
        for (const p of scopeProcs) {
          const v = processValues(seed as ResourcesSeed, p, s)?.[metric];
          if (v !== null && v !== undefined) {
            vals.push(v);
            any++;
          }
        }
      }
      n = Math.max(n, any);
    }
    const avg = vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
    points.push({ t: new Date(t).toISOString(), avg, min: vals.length ? Math.min(...vals) : null, max: vals.length ? Math.max(...vals) : null, instances: n });
  }
  const limits = scopeProcs.filter((p) => p.resources);
  const limit =
    metric === "mem_working_set" ? (limits.length && limits.every((p) => p.memLimit) ? Math.max(...limits.map((p) => p.memLimit as number)) : null)
    : metric === "cpu_cores" ? (limits.length && limits.every((p) => p.cpuLimit) ? Math.max(...limits.map((p) => p.cpuLimit as number)) : null)
    : null;
  return { metric, unit: RESOURCE_UNIT[metric], range, from: new Date(start).toISOString(), to: new Date(start + points.length * bs * 1000).toISOString(), bucket_seconds: bs, limit, points };
}

/** The scenario's processes as `GET /apps/{id}/status` lists its instances, newest first. */
function resourceInstances(seed: ResourcesSeed): Record<string, unknown>[] {
  const now = Date.now();
  return seed.procs
    .map((p) => {
      const startedAt = seed.at - p.start;
      const endedAt = p.end === null ? null : seed.at - p.end;
      const last = endedAt ?? now - 12_000;
      const group = seed.procs.filter((x) => containerKey(x) === containerKey(p));
      const c = p.resources ? containerValues(seed, group, Math.min(last, now)) ?? containerValues(seed, [p], startedAt + 1000) : null;
      const pv = p.resources ? processValues(seed, p, Math.min(last, now)) : null;
      const cores = p.resources && !isServerlessProc(p) ? p.cpu(procAge(seed, p, last), sampleK(last)) : null;
      const rt = pv ? { event_loop_p99: pv.event_loop_p99 ?? null, heap_used: pv.heap_used ?? null, gc_pause_ms: pv.gc_pause ?? null } : null;
      const resources = p.resources
        ? {
            limit_source: p.limit_source,
            cpu_pct: cores === null ? null : p.cpuLimit ? (cores / p.cpuLimit) * 100 : (cores / 8) * 100,
            cpu_cores: cores,
            cpu_limit_cores: p.cpuLimit,
            mem_working_set: c?.mem_working_set ?? null,
            mem_rss: pv?.mem_rss ?? null,
            mem_pss: pv?.mem_pss ?? null,
            mem_limit: p.memLimit,
            mem_pct: c?.mem_pct ?? null,
            throttled_ratio: c?.throttled_ratio ?? null,
            runtime: rt && Object.values(rt).some((v) => v !== null) ? rt : null,
            processes: p.platform === "k8s" || p.platform === "ecs"
              ? [
                  { pid: 1, ppid: 0, comm: p.runtime.startsWith("python") ? "gunicorn" : p.runtime.split(" ")[0], cpu_pct: 0.4, rss: 38 * MiB },
                  ...group
                    .filter((x) => x.end === null && x.pid !== 1)
                    .map((x) => ({ pid: x.pid, ppid: 1, comm: "gunicorn", cpu_pct: x.cpu(procAge(seed, x, last), sampleK(last)) * 100, rss: x.rss(procAge(seed, x, last), sampleK(last)) })),
                  { pid: 27, ppid: 0, comm: "sh", cpu_pct: 0, rss: 1.2 * MiB },
                ]
              : null,
          }
        : null;
      const spark = p.resources
        ? {
            cpu_pct: Array.from({ length: 60 }, (_, m) => {
              const t = now - (59 - m) * MIN;
              if (!procAlive(seed, p, t) || isServerlessProc(p)) return null;
              const v = p.cpu(procAge(seed, p, t), sampleK(t));
              return p.cpuLimit ? (v / p.cpuLimit) * 100 : (v / 8) * 100;
            }),
            mem: Array.from({ length: 60 }, (_, m) => {
              const t = now - (59 - m) * MIN;
              // The process's RSS, as the query service sends it.
              return procAlive(seed, p, t) ? p.rss(procAge(seed, p, t), sampleK(t)) : null;
            }),
          }
        : null;
      const quiet = now - last;
      return {
        instance_id: p.id,
        environment: p.env,
        status: quiet < 2 * MIN ? "reporting" : quiet < HOUR ? "stale" : "silent",
        stats: {},
        sdk_name: p.sdk[0],
        sdk_version: p.sdk[1],
        sdk_latest_version: p.sdk[2],
        sdk_outdated: p.sdk[1] !== p.sdk[2],
        runtime: p.runtime,
        release: p.release,
        commit: p.commit,
        first_seen_at: new Date(startedAt).toISOString(),
        last_seen_at: new Date(last).toISOString(),
        pid: p.pid,
        hostname: p.hostname,
        hostname_guess: p.hostname_guess ?? false,
        container_id: p.container_id,
        pod_name: p.pod_name,
        pod_uid: p.pod_uid,
        namespace: p.namespace,
        node_name: p.node_name,
        platform: p.platform,
        region: p.region,
        process_start_time: p.resources ? new Date(startedAt).toISOString() : null,
        uptime_s: p.resources ? Math.round((last - startedAt) / 1000) : null,
        ended_at: endedAt === null ? null : new Date(endedAt).toISOString(),
        ended_reason: p.ended_reason,
        resources,
        spark,
        requests: p.req,
        signals: p.signals ?? [],
      };
    })
    .sort((a, b) => String(b.last_seen_at).localeCompare(String(a.last_seen_at)));
}

/** `GET /apps/{id}/instance-events`: an ended process's end as a restart or OOM event in the window, newest first. */
function resourceEvents(seed: ResourcesSeed | undefined, q: URLSearchParams): Record<string, unknown> {
  const range = q.get("range") ?? "24h";
  const span = RESOURCE_SPAN[range] ?? 24 * HOUR;
  const env = q.get("environment") ?? q.get("env") ?? "";
  const from = Date.now() - span;
  const events = (seed?.procs ?? [])
    .filter((p) => p.end !== null && p.ended_reason && p.ended_reason !== "graceful" && (!env || p.env === env) && seed!.at - p.end >= from)
    .map((p) => ({
      kind: p.ended_reason,
      at: new Date(seed!.at - (p.end as number)).toISOString(),
      environment: p.env,
      instance_id: p.id,
      container_id: p.container_id,
      pod_name: p.pod_name,
      details: p.ended_reason === "oom" ? { replaced_by: "", last_seen_at: new Date(seed!.at - (p.end as number) - 15_000).toISOString() } : {},
    }))
    .sort((a, b) => String(b.at).localeCompare(String(a.at)));
  return { range, from: new Date(from).toISOString(), to: new Date().toISOString(), events };
}

function capturePolicyOf(app: { id: string; slug: string }): Record<string, unknown> {
  return {
    app_id: app.id,
    app: app.slug,
    project: PROJECT,
    enabled: true,
    sample_rate: 1,
    capture_headers: true,
    capture_request_body: true,
    capture_response_body: true,
    max_payload_bytes: null,
    resources: { enabled: true, min_interval_s: 15, disabled_collectors: [] },
    updated_at: null,
    updated_by: null,
    ...capturePolicies.get(app.id),
  };
}

/** shop's saved deny list (#599); null until saved. */
/** shop's health checks (#608) and their failures by check id, newest first. */
let healthChecks: Record<string, unknown>[] = [];
let healthCheckEvents: Record<string, Record<string, unknown>[]> = {};

let privacyPolicy: { mask_query_params: string[]; mask_headers: string[]; mask_body_fields: string[]; updated_at: string } | null = null;

/** shop's source repository link (#820); null until set. */
let shopRepository: string | null = null;

/** shop as `GET /projects/shop` answers it, with the templates the API derives for known hosts. */
function shopProject(): Record<string, unknown> {
  const layout: Record<string, [string, string]> = {
    "github.com": ["/commit/", "/releases/tag/"],
    "gitlab.com": ["/-/commit/", "/-/releases/"],
    "bitbucket.org": ["/commits/", "/src/"],
  };
  const known = shopRepository ? layout[new URL(shopRepository).host] : undefined;
  return {
    id: "prj_shop", slug: PROJECT, name: "Shop", org_slug: "acme", environments: ["production"], role: "admin",
    repository_url: shopRepository,
    commit_url_template: known ? `${shopRepository}${known[0]}{commit}` : null,
    release_url_template: known ? `${shopRepository}${known[1]}{release}` : null,
  };
}

/** The links the API builds for in-app frames of the first app's stack at commit c0ffee (internal/sourcelinks). */
/** The Suspect commits of the seeded Issues: found but partial (…0001), no commit on the Deploy (…0002), no frames (…0003) and still pending (…0004). */
function fakeSuspectCommits(id: string) {
  const base = { partial: false, checked: 0, total: 0, commits: [] as object[], untrusted: true };
  if (id.endsWith("0001")) {
    const commit = (sha: string, message: string, match: string) => ({ sha, url: `https://github.com/acme/shop/commit/${sha}`, message, author: "Ada Lovelace", time: "2026-11-04T10:00:00Z", file: "/app/orders.py", line: 42, function: "load", match });
    return {
      ...base, state: "found", partial: true, checked: 250, total: 300, reason: "Only the latest 250 of 300 commits were checked", base: "base0001", head: "head0001",
      compare_url: "https://github.com/acme/shop/compare/base0001...head0001",
      commits: [commit("aaaa0003", "Reject empty order ids", "line"), commit("aaaa0004", "Log order lookups", "file")],
    };
  }
  if (id.endsWith("0002")) return { ...base, state: "not_known", reason: "Deploys don't report their commit: set APILENS_COMMIT" };
  if (id.endsWith("0003")) return { ...base, state: "not_known", reason: "The stack has no in-app frames" };
  return { ...base, state: "pending" };
}

function linkFrames(stack: { exceptions: { frames: { file?: string; line?: number; in_app: boolean; url?: string }[] }[] }) {
  const app = managedApp(shopApps[0], 0);
  const repo = ((app.repository_url as string | null) ?? shopRepository)?.replace(/\/$/, "");
  if (!repo) return;
  const host = new URL(repo).host;
  const from = String(app.path_from);
  const to = String(app.path_to);
  for (const e of stack.exceptions) {
    for (const f of e.frames) {
      if (!f.in_app || !f.file) continue;
      const file = (from === "" || f.file.startsWith(from) ? to + f.file.slice(from.length) : f.file).replace(/^\.\//, "").replace(/^\/+/, "");
      const at = `${f.line ? `#L${f.line}` : ""}`;
      if (host === "github.com") f.url = `${repo}/blob/c0ffee/${file}${at}`;
      else if (host === "gitlab.com") f.url = `${repo}/-/blob/c0ffee/${file}${at}`;
      else if (host === "bitbucket.org") f.url = `${repo}/src/c0ffee/${file}${f.line ? `#${file.split("/").pop()}-${f.line}` : ""}`;
    }
  }
}

/** The API's check of a repository link (NormalizeRepositoryURL): its canonical form, or why not. */
function fakeRepositoryUrl(raw: string): { ok: true; url: string } | { ok: false; reason: string } {
  const s = raw.trim();
  if (s === "") return { ok: true, url: "" };
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return { ok: false, reason: "The repository link is not a URL." };
  }
  if (u.protocol !== "https:") return { ok: false, reason: "The repository link must start with https://." };
  if (u.username || u.password || u.search || u.hash) return { ok: false, reason: "The repository link must not carry credentials, a query or a fragment." };
  if (!["github.com", "gitlab.com", "bitbucket.org"].includes(u.host)) return { ok: false, reason: "The repository must be on github.com, gitlab.com or bitbucket.org." };
  const path = u.pathname.replace(/\/+$/, "").replace(/\.git$/, "");
  if (path.split("/").filter(Boolean).length < 2) return { ok: false, reason: "The repository link must name a repository, like https://github.com/acme/shop." };
  return { ok: true, url: `https://${u.host}${path}` };
}

function privacyPolicyOf(): Record<string, unknown> {
  return {
    app: null,
    mask_query_params: privacyPolicy?.mask_query_params ?? [],
    mask_headers: privacyPolicy?.mask_headers ?? [],
    mask_body_fields: privacyPolicy?.mask_body_fields ?? [],
    defaults: {
      mask_query_params: ["auth", "api.?key", "secret", "token", "password", "pwd"],
      mask_headers: ["auth", "api.?key", "secret", "token", "cookie"],
      sensitive_headers: ["authorization", "proxy-authorization", "cookie", "set-cookie", "x-api-key", "api-key", "x-auth-token", "x-amz-security-token", "x-csrf-token"],
      mask_body_fields: ["password", "pwd", "token", "secret", "auth", "card.?number", "ccv", "cvv", "cvc", "ssn"],
    },
    updated_at: privacyPolicy?.updated_at ?? null,
  };
}

function seedApiKey(input: Record<string, unknown>): FakeApiKey {
  const str = (v: unknown) => (typeof v === "string" ? v : null);
  return {
    id: str(input.id) ?? randomUUID(),
    name: String(input.name ?? "Key"),
    prefix: String(input.prefix ?? `apl_live_${token().slice(0, 7)}`),
    scopes: Array.isArray(input.scopes) ? input.scopes.map(String) : ["ingest"],
    can_create_apps: Array.isArray(input.app_ids) ? false : input.can_create_apps !== false,
    app_ids: Array.isArray(input.app_ids) ? input.app_ids.map(String) : null,
    apps_seen: Array.isArray(input.apps_seen) ? (input.apps_seen as FakeApiKey["apps_seen"]) : [],
    created_at: String(input.created_at ?? new Date().toISOString()),
    expires_at: typeof input.expires_at === "string" ? input.expires_at : null,
    last_used_at: typeof input.last_used_at === "string" ? input.last_used_at : null,
    revoked_at: typeof input.revoked_at === "string" ? input.revoked_at : null,
    created_by: typeof input.created_by === "object" && input.created_by !== null ? (input.created_by as FakeApiKey["created_by"]) : undefined,
    environments: Array.isArray(input.environments) ? input.environments.map(String) : null,
    last_used_ip: str(input.last_used_ip),
    last_used_sdk: str(input.last_used_sdk),
    rate_limit_per_minute: typeof input.rate_limit_per_minute === "number" ? input.rate_limit_per_minute : null,
    rotated_from: str(input.rotated_from),
    rotated_to: str(input.rotated_to),
  };
}

interface Seeds {
  /** Extra rows for paging tests: that many more members, pending invitations and other sessions. */
  extra?: { members?: number; invitations?: number; sessions?: number };
  passkeys?: Record<string, unknown>[];
  capabilities?: string[];
  /** "measured": the four keys of `measuredKeys` (#804). */
  apiKeys?: Record<string, unknown>[] | "measured";
  sso?: Record<string, unknown>;
  joinable?: Record<string, unknown>[];
  /** Organizations the user owns, as if created through `POST /orgs` (#802). */
  orgs?: { slug: string; name: string }[];
  /** Invitations waiting for the user's address, as Welcome lists them. */
  invitations?: Record<string, unknown>[];
  /** A brand-new user: no acme, no shop, as a first sign-in really is (the Welcome screen). */
  noOrgs?: boolean;
}

/** An organization a fake user may join by verified email domain (#329). */
interface FakeJoinable {
  id: string;
  slug: string;
  name: string;
  member_count: number;
  member_initials: string[];
  projects: string[];
}
/** User id → the organizations they may join; user id → the slugs they joined. */
const joinableByUser = new Map<string, FakeJoinable[]>();
const joinedByUser = new Map<string, Set<string>>();

/** A pending invitation to a fake user's own address, as `GET /users/me/invitations` lists it. */
interface MyInvite {
  id: string;
  org_slug: string;
  org_name: string;
  role: string;
  invited_by_name: string;
  expires_at: string;
  /** The organization's projects, once the invitation is accepted. */
  projects: string[];
  accepted: boolean;
}
/** User id → the invitations waiting for their address. */
const myInvitesByUser = new Map<string, MyInvite[]>();
/** Users seeded without an organization: a first sign-in, before Welcome. */
const noOrgsUsers = new Set<string>();

function seedMyInvite(input: Record<string, unknown>): MyInvite {
  const slug = String(input.org_slug ?? "globex");
  return {
    id: typeof input.id === "string" ? input.id : randomUUID(),
    org_slug: slug,
    org_name: String(input.org_name ?? slug),
    role: String(input.role ?? "member"),
    invited_by_name: String(input.invited_by_name ?? "Olive Owner"),
    expires_at: String(input.expires_at ?? new Date(Date.now() + 7 * 86_400_000).toISOString()),
    projects: Array.isArray(input.projects) ? input.projects.map(String) : [],
    accepted: false,
  };
}

/** The organizations `id` joined by accepting an invitation, as the context lists them. */
function invitedOrgsOf(id: string) {
  const bySlug = new Map<string, MyInvite>();
  for (const inv of myInvitesByUser.get(id) ?? []) if (inv.accepted) bySlug.set(inv.org_slug, inv);
  return [...bySlug.values()].map((inv) => ({
    id: `org_${inv.org_slug}`,
    slug: inv.org_slug,
    name: inv.org_name,
    role: inv.role,
    projects: inv.projects.map((p) => ({ id: `prj_${p}`, slug: p, name: p, environments: ["production"], app_count: 1, role: "editor" })),
  }));
}

function seedJoinable(input: Record<string, unknown>): FakeJoinable {
  const slug = String(input.slug);
  return {
    id: `org_${slug}`,
    slug,
    name: String(input.name ?? slug),
    member_count: Number(input.member_count ?? 3),
    member_initials: Array.isArray(input.member_initials) ? input.member_initials.map(String) : [],
    projects: Array.isArray(input.projects) ? input.projects.map(String) : [],
  };
}

/** The organizations `id` joined by domain, as the context lists them. */
function joinedOrgs(id: string) {
  const joined = joinedByUser.get(id) ?? new Set<string>();
  return (joinableByUser.get(id) ?? [])
    .filter((o) => joined.has(o.slug))
    .map((o) => ({
      id: o.id,
      slug: o.slug,
      name: o.name,
      role: "member",
      projects: o.projects.map((p) => ({ id: `prj_${p}`, slug: p, name: p, environments: ["production"], app_count: 1, role: "editor" })),
    }));
}

/** User id → acme's SSO connection as that user sees it (absent: none configured). */
const ssoByUser = new Map<string, Record<string, unknown>>();

function ssoConnection(fields: Record<string, unknown>): Record<string, unknown> {
  const now = new Date().toISOString();
  return {
    issuer: "https://idp.example.com",
    client_id: "apilens",
    domains: ["example.com"],
    enforce: false,
    default_role: "member",
    created_at: now,
    updated_at: now,
    last_login_at: null,
    ...fields,
    client_secret: "********",
    redirect_uri: `${SELF}/api/v1/auth/sso/acme/callback`,
    start_url: `${SELF}/api/v1/auth/sso/acme/start`,
  };
}

/** `extra` of the handoff: numbered @example.com members, invitations and older sessions (at most 500 each). */
function seedExtra(id: string, extra: Seeds["extra"]) {
  const n = (v: unknown) => (typeof v === "number" && Number.isInteger(v) && v > 0 ? Math.min(v, 500) : 0);
  const pad = (i: number) => String(i).padStart(3, "0");
  const members = membersByUser.get(id) ?? [];
  for (let i = 1; i <= n(extra?.members); i++) {
    members.push({ user: { id: randomUUID(), email: `teammate${pad(i)}@example.com`, name: `Teammate ${pad(i)}`, avatar_url: "" }, role: i % 5 === 0 ? "viewer" : "member", joined_at: ago(i), last_login_at: null });
  }
  membersByUser.set(id, members.sort((a, b) => a.joined_at.localeCompare(b.joined_at)));
  const invitations = invitationsByUser.get(id) ?? [];
  for (let i = 1; i <= n(extra?.invitations); i++) {
    invitations.push({ id: randomUUID(), email: `invitee${pad(i)}@example.com`, role: "member", created_at: ago(60 + i), expires_at: new Date(Date.now() - (60 + i) * 60_000 + INVITE_TTL_MS).toISOString(), resent_at: null });
  }
  invitationsByUser.set(id, invitations);
  const sessions = sessionsByUser.get(id) ?? [];
  const expires = new Date(Date.now() + 30 * 24 * 3600_000).toISOString();
  for (let i = 1; i <= n(extra?.sessions); i++) {
    sessions.push({ id: randomUUID(), access: null, device_label: `Device ${pad(i)}`, user_agent: `Device ${pad(i)} (fake)`, ip: "192.0.2.1", amr: ["email"], created_at: ago(24 * 60 + i), last_seen_at: ago(60 + i), expires_at: expires });
  }
  sessionsByUser.set(id, sessions);
}

/** The user's actions on shop: seeded ones, else what their role allows. */
const capabilitiesOf = (id: string): string[] => capabilities.get(id) ?? capabilitiesFor(roleOf(id));

function bundle(next: string, seeds: Seeds = {}, role: Role = "owner") {
  const id = randomUUID();
  const access = `at_${token()}`;
  seedSessions(id, access);
  seedMembers(id, role);
  seedInvitations(id);
  seedExtra(id, seeds.extra);
  passkeys.set(id, (seeds.passkeys ?? []).map(seedPasskey));
  if (seeds.capabilities) capabilities.set(id, seeds.capabilities);
  apiKeys.set(id, seeds.apiKeys === "measured" ? measuredKeys() : (seeds.apiKeys ?? []).map(seedApiKey));
  if (seeds.sso) ssoByUser.set(id, ssoConnection(seeds.sso));
  joinableByUser.set(id, (seeds.joinable ?? []).map(seedJoinable));
  myInvitesByUser.set(id, (seeds.invitations ?? []).map(seedMyInvite));
  if (seeds.noOrgs) noOrgsUsers.add(id);
  for (const o of seeds.orgs ?? []) createdOrgs.set(o.slug, { id: `org_${randomUUID()}`, slug: o.slug, name: o.name, role: "owner", owner: id });
  return {
    access_token: access,
    refresh_token: `rt_${token()}`,
    expires_in: 900,
    user: {
      id,
      email: "you@example.com",
      email_verified: true,
      name: "Fake User",
      avatar_url: null,
      preferences: {},
      onboarding: { step: null, completed: false },
      created_at: new Date().toISOString(),
    },
    next,
  };
}

/** The fake user's profile (#340): what `PATCH /users/me` and the email change move. */
const PROFILE_DEFAULTS = { name: "Fake User", email: "you@example.com", soleOwner: true };
const profile = { ...PROFILE_DEFAULTS, pendingEmail: null as string | null };

/** Each fake user's saved onboarding progress (#327): the step, answers and whether it is done. */
const onboardingByUser = new Map<string, { step: string | null; completed: boolean; answers: Record<string, unknown> }>();
const onboardingOf = (id: string) => onboardingByUser.get(id) ?? { step: null, completed: false, answers: {} };
const ONBOARDING_ANSWERS: Record<string, RegExp> = {
  org_slug: /^([a-z0-9][a-z0-9-]{0,62})?$/,
  project_slug: /^([a-z0-9][a-z0-9-]{0,62})?$/,
};

/** Invitations by token (#337); every address is @example.com. */
const INVITES: Record<string, { email: string; masked: string; expired?: boolean; project?: boolean }> = {
  inv_globex: { email: "you@example.com", masked: "y***@example.com" },
  inv_other: { email: "someone@example.com", masked: "s***@example.com" },
  inv_expired: { email: "you@example.com", masked: "y***@example.com", expired: true },
  inv_checkout: { email: "you@example.com", masked: "y***@example.com", project: true },
};
/** The organization every fake invitation is to. */
const GLOBEX = {
  id: "org_globex",
  slug: "globex",
  name: "Globex",
  role: "member",
  projects: [{ id: "prj_globex", slug: "storefront", name: "storefront", environments: ["production"], app_count: 1, role: "editor" }],
};
/** Users who accepted an invitation. */
const joinedGlobex = new Set<string>();
/** Globex's restricted project an `inv_checkout` invitation gives a Viewer role on (#809). */
const CHECKOUT = { id: "prj_checkout", slug: "checkout", name: "Checkout", environments: ["production"], app_count: 0, role: "viewer" };
/** Users who accepted `inv_checkout`. */
const joinedCheckout = new Set<string>();
/** Globex as `users/me/context` lists it for `id`. */
const globexOf = (id: string) => (joinedCheckout.has(id) ? { ...GLOBEX, projects: [...GLOBEX.projects, CHECKOUT] } : GLOBEX);

/** Each fake user's preferences (#328): the home screen picked in onboarding. */
const preferencesByUser = new Map<string, Record<string, unknown>>();
const preferencesOf = (id: string) => preferencesByUser.get(id) ?? {};
const HOME_SCREENS = new Set(["endpoints", "requests", "exceptions"]);
/** Organizations created through `POST /orgs` (#330), by slug; the creator owns each. */
const createdOrgs = new Map<string, { id: string; slug: string; name: string; role: string; owner: string }>();
const ORG_SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/;
/** Slugs no new organization can use: the seeded organizations plus reserved words. */
const TAKEN_ORG_SLUGS = new Set(["acme", "beta", "globex", "admin", "apilens"]);
/** Answers available to the check but slug_taken to the create: someone took it in between. */
const RACE_SLUG = "race-lost";
/** An organization whose `POST /orgs/{org}/projects` always answers 500, for the failed-project path. */
const PROJECT_FAIL_ORG = "project-fails";
/** An organization where every project address is taken, suggestions included: the retry fails too. */
const PROJECT_TAKEN_ORG = "every-address-taken";
const orgSlugTaken = (slug: string) => TAKEN_ORG_SLUGS.has(slug) || createdOrgs.has(slug) || slug === RACE_SLUG;
const orgSlugSuggestions = (slug: string) => [`${slug}-hq`, `${slug}-2`, `${slug}-team`].filter((s) => !orgSlugTaken(s));
/** Projects created through `POST /orgs/{slug}/projects` (#331), by slug. */
const createdProjects = new Map<string, { id: string; slug: string; name: string; environments: string[]; org: string; owner: string }>();
/** Slugs no new project can use: the seeded projects plus a reserved word. */
const TAKEN_PROJECT_SLUGS = new Set(["shop", "storefront", "admin"]);
const projectSlugTaken = (slug: string) => TAKEN_PROJECT_SLUGS.has(slug) || createdProjects.has(slug) || slug === RACE_SLUG;
const projectSlugSuggestions = (slug: string) => [`${slug}-api`, `${slug}-2`, `${slug}-app`].filter((s) => !projectSlugTaken(s));
const ENV_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** The projects user `id` created in organization `org`, as the context lists them. */
const createdProjectsOf = (id: string, org: string) =>
  [...createdProjects.values()]
    .filter((p) => p.owner === id && p.org === org)
    .map(({ id: pid, slug, name, environments }) => ({ id: pid, slug, name, environments, app_count: 1, role: "admin" }));
const createdOrgsOf = (id: string) =>
  [...createdOrgs.values()].filter((o) => o.owner === id).map(({ owner: _owner, ...o }) => ({ ...o, projects: createdProjectsOf(id, o.slug) }));

/** shop's name in the context: "shop" until General (#815) renames it, so the sidebar shows the new name. */
function shopContextName(): string {
  return projectState.project.name === measuredProject().name ? "shop" : projectState.project.name;
}

/** shop as the context lists it: under its current slug after a rename, gone once deleted (#821). */
function shopInContext(id: string) {
  const p = projectState.project;
  if (p.deleted_at !== null) return [];
  return [{ id: "prj_fake", slug: p.slug, name: shopContextName(), environments: shopEnvironments, app_count: shopApps.length, role: projectRoleOf(capabilitiesOf(id)) }];
}

/** `GET /users/me/context` for a signed-in fake user: one org with one project (plus globex once invited). */
function context(id: string) {
  const role = roleOf(id);
  const progress = onboardingOf(id);
  return {
    user: {
      id,
      email: profile.email,
      email_verified: true,
      name: profile.name,
      avatar_url: null,
      preferences: preferencesOf(id),
      onboarding: { step: progress.step, completed: progress.completed, answers: progress.answers },
      created_at: new Date().toISOString(),
    },
    orgs: [
      ...(noOrgsUsers.has(id)
        ? []
        : [
            {
              id: "org_fake",
              slug: "acme",
              name: "Acme",
              role,
              projects: [...shopInContext(id), ...createdProjectsOf(id, "acme")],
            },
          ]),
      ...(joinedGlobex.has(id) ? [globexOf(id)] : []),
      ...createdOrgsOf(id),
      ...joinedOrgs(id),
      ...invitedOrgsOf(id),
    ],
    last_project_slug: noOrgsUsers.has(id) ? null : "shop",
    // Every fake sign-in is a new user, so onboarding is still open: `/onboarding/*` shows (#326).
    onboarding: { step: progress.step, completed: progress.completed },
    capabilities: {
      ...(projectState.project.deleted_at === null ? { [projectState.project.slug]: capabilitiesOf(id) } : {}),
      ...(joinedGlobex.has(id) ? { storefront: capabilitiesFor("member") } : {}),
      ...(joinedCheckout.has(id) ? { checkout: capabilitiesFor("viewer") } : {}),
      ...Object.fromEntries(joinedOrgs(id).flatMap((o) => o.projects.map((p) => [p.slug, capabilitiesFor("member")]))),
      ...Object.fromEntries(invitedOrgsOf(id).flatMap((o) => o.projects.map((p) => [p.slug, capabilitiesFor("member")]))),
    },
    sections,
    instance_admin: repoHost.instanceAdmin,
  };
}

function issueHandoff(
  next: string,
  secret?: string,
  backupCodes: string[] = [],
  seeds: Seeds = {},
  stale = false,
  role: Role = "owner",
): string {
  const code = token();
  if (secret) {
    const pre = token();
    preAuths.set(pre, {
      secret: base32Decode(secret),
      backupCodes: new Set(backupCodes.map(normalizeBackup)),
      next,
      attempts: 0,
    });
    handoffs.set(code, { status: "2fa_required", pre_auth_token: pre, next });
  } else {
    const b = bundle(next, seeds, role);
    totps.set(b.access_token, { pending: null, secret: null, confirmedAt: null, backupCodes: new Set(), stale });
    handoffs.set(code, b);
  }
  return code;
}

/** The signed-in user's id, from `Authorization: Bearer at_…`. */
// Explore's conditions (#1052): `filter=field:op:value`, as internal/query reads them. One field's
// `eq` (and `contains`) values are alternatives; `neq` and `ncontains` each exclude; the rest AND.
type FakeCond = { field: string; op: string; value: string };
function fakeConds(url: URL, except = ""): FakeCond[] {
  const out: FakeCond[] = [];
  for (const raw of url.searchParams.getAll("filter")) {
    const i = raw.indexOf(":");
    const j = raw.indexOf(":", i + 1);
    if (i < 0 || j < 0) continue;
    const field = raw.slice(0, i).toLowerCase();
    if (field === except) continue;
    out.push({ field, op: raw.slice(i + 1, j).toLowerCase(), value: raw.slice(j + 1) });
  }
  return out;
}
function statusTermMatch(code: number, term: string): boolean {
  return term.split(",").some((t) => {
    const s = t.trim().toLowerCase();
    if (/^[1-5]xx$/.test(s)) return String(code)[0] === s[0];
    const [lo, hi] = s.split("-").map(Number);
    return hi === undefined ? code === lo : code >= lo && code <= hi;
  });
}
function condHit(r: Record<string, unknown>, c: FakeCond): boolean {
  const has = (v: unknown, needle: string) => String(v ?? "").toLowerCase().includes(needle.toLowerCase());
  const contains = c.op === "contains" || c.op === "ncontains";
  const v = c.value;
  switch (c.field) {
    case "path": {
      if (contains) return has(r.path, v) || has(r.raw_path, v);
      return r.path === v || (!/[{<]|\/:/.test(v) && has(r.raw_path, v));
    }
    case "url":
      return contains ? has(r.raw_path, v) : r.raw_path === v;
    case "consumer":
      return contains ? has(r.consumer_id, v) || has(r.consumer_name, v) : r.consumer_id === v || r.consumer_name === v;
    case "method":
      return String(r.method).toUpperCase() === v.toUpperCase();
    case "app":
      return String(r.app_id ?? "").toLowerCase() === v.toLowerCase();
    case "env":
      return r.environment === v;
    case "status":
      return statusTermMatch(Number(r.status_code), v);
    case "latency":
    case "request_size":
    case "response_size": {
      const n = Number(r[c.field === "latency" ? "response_time_ms" : c.field] ?? 0);
      if (c.op === "gt") return n >= Number(v);
      if (c.op === "lt") return n <= Number(v);
      const [lo, hi] = v.split("-").map(Number);
      return n >= lo && n <= hi;
    }
    case "payload": {
      const d = (r.detail ?? {}) as Record<string, unknown>;
      const q = (d.request ?? {}) as Record<string, unknown>;
      return has(q.request_body, v) || has(q.response_body, v);
    }
    case "sampled":
      return (r.sampled !== false) === (v === "true");
    default: {
      const col = c.field === "ip" ? "ip_address" : c.field;
      return contains ? has(r[col], v) : String(r[col] ?? "") === v;
    }
  }
}
function condsMatch(r: Record<string, unknown>, conds: FakeCond[]): boolean {
  const groups = new Map<string, FakeCond[]>();
  for (const c of conds) {
    if (c.op === "neq" || c.op === "ncontains") {
      if (condHit(r, c)) return false;
    } else if (c.op === "eq" || c.op === "contains") {
      const k = `${c.field}:${c.op}`;
      groups.set(k, [...(groups.get(k) ?? []), c]);
    } else if (!condHit(r, c)) return false;
  }
  for (const g of groups.values()) if (!g.some((c) => condHit(r, c))) return false;
  return true;
}

function signedInUser(req: IncomingMessage): string | undefined {
  const auth = req.headers.authorization ?? "";
  return auth.startsWith("Bearer ") ? userByAccess.get(auth.slice(7)) : undefined;
}

const b64u = (b: Buffer) => b.toString("base64url");

function send(res: ServerResponse, status: number, body?: unknown, type = "application/json") {
  res.writeHead(status, { "content-type": type, "cache-control": "no-store" });
  res.end(body === undefined ? "" : typeof body === "string" ? body : JSON.stringify(body));
}

function problem(res: ServerResponse, status: number, code: string) {
  send(res, status, { status, title: code, code }, "application/problem+json");
}

function redirect(res: ServerResponse, location: string) {
  res.writeHead(302, { location, "cache-control": "no-store", "referrer-policy": "no-referrer" });
  res.end();
}

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
}

const escape = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

async function handle(req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url ?? "/", SELF);
  const path = url.pathname;
  const q = url.searchParams;

  if (req.method === "GET" && path === "/healthz") return send(res, 200, { ok: true });
  if (req.method === "GET" && path === "/api/v1/auth/providers") {
    return send(res, 200, { email: true, passkeys: true, google: true, github: true, sso: true });
  }

  if (req.method === "GET" && path === "/api/v1/auth/sso/lookup") {
    const org = ssoOrgFor(q.get("email") ?? "");
    if (!org) return send(res, 200, { sso: false, enforced: false });
    return send(res, 200, { sso: true, enforced: org.enforce, org_name: org.name, start_url: ssoStartUrl(org.slug) });
  }
  if (req.method === "POST" && path === "/api/v1/auth/email/start") {
    const { email, next: rawNext } = await readBody(req);
    const org = ssoOrgFor(String(email ?? ""));
    if (org?.enforce) {
      return send(res, 403, { status: 403, title: "Forbidden", code: "sso_required", start_url: ssoStartUrl(org.slug) }, "application/problem+json");
    }
    const addr = normalizeEmail(email);
    const next = typeof rawNext === "string" && rawNext !== "" ? safeNext(rawNext) : "";
    if (addr === null || next === null) return problem(res, 400, "invalid_request");
    // A new email replaces the address's outstanding one, as in emailauth.Issue.
    emailCodes.set(addr, { next, expiresAt: Date.now() + EMAIL_CODE_TTL_MS, attempts: 0 });
    return send(res, 200, { sent: true, retry_after: 30 });
  }
  if (req.method === "POST" && path === "/api/v1/auth/email/verify") {
    const { email, code } = await readBody(req);
    const addr = normalizeEmail(email);
    if (addr === null || typeof code !== "string" || code === "") return problem(res, 400, "invalid_request");
    const pending = emailCodes.get(addr);
    if (!pending) return problem(res, 400, "invalid_code");
    if (pending.attempts >= EMAIL_CODE_MAX_ATTEMPTS) return problem(res, 429, "too_many_attempts");
    const match = parseEmailCode(code) === EMAIL_OTP;
    if (Date.now() >= pending.expiresAt) return problem(res, 400, match ? "code_expired" : "invalid_code");
    if (!match) {
      pending.attempts++;
      const locked = pending.attempts >= EMAIL_CODE_MAX_ATTEMPTS;
      return problem(res, locked ? 429 : 400, locked ? "too_many_attempts" : "invalid_code");
    }
    emailCodes.delete(addr);
    // Every fake sign-in is a new user: with no `next`, onboarding, as identity does for a first sign-in.
    const b = bundle(pending.next || "/onboarding/welcome");
    totps.set(b.access_token, { pending: null, secret: null, confirmedAt: null, backupCodes: new Set(), stale: false });
    return send(res, 200, b);
  }

  const sso = path.match(/^\/api\/v1\/auth\/sso\/([a-z0-9-]+)\/(start|callback)$/);
  if (req.method === "GET" && sso) {
    const [, org, step] = sso;
    if (!Object.values(SSO_ORGS).some((o) => o.slug === org)) return problem(res, 404, "not_found");
    if (step === "start") {
      const next = safeNext(q.get("next") ?? "");
      if (next === null) return problem(res, 400, "invalid_request");
      const state = token();
      const loginHint = q.get("login_hint") ?? "";
      ssoStates.set(state, { org, next, loginHint, remember: q.get("remember") === "true" });
      const authorize = new URLSearchParams({
        response_type: "code",
        client_id: `apilens-${org}`,
        redirect_uri: `${SELF}/api/v1/auth/sso/${org}/callback`,
        scope: "openid email profile",
        state,
        login_hint: loginHint,
      });
      return redirect(res, `${SELF}/fake-idp/authorize?${authorize}`);
    }
    const state = q.get("state") ?? "";
    const st = ssoStates.get(state);
    ssoStates.delete(state);
    if (!st || st.org !== org) return redirect(res, `${UI_URL}/sign-in?error=oauth_state_mismatch`);
    if (q.get("error")) return redirect(res, `${UI_URL}/sign-in?error=oauth_denied`);
    // An SSO sign-in joins the organization, so even a new user skips onboarding.
    const code = issueHandoff(st.next === "" ? "/" : st.next);
    // Like identity, the handoff echoes the remember choice of the start URL.
    Object.assign(handoffs.get(code) as object, { remember: st.remember });
    return redirect(res, `${UI_URL}/auth/callback?${new URLSearchParams({ code })}`);
  }

  if (req.method === "GET" && path === "/fake-idp/authorize") {
    const back = q.get("redirect_uri") ?? "";
    const state = q.get("state") ?? "";
    if (!back.startsWith(`${SELF}/api/v1/auth/sso/`)) return problem(res, 400, "invalid_request");
    const allow = `${back}?${new URLSearchParams({ code: `idp_${token()}`, state })}`;
    const deny = `${back}?${new URLSearchParams({ error: "access_denied", state })}`;
    return send(
      res,
      200,
      `<!doctype html><title>Fake IdP</title><h1>Fake IdP sign-in</h1>` +
        `<p>Client <code>${escape(q.get("client_id") ?? "")}</code></p>` +
        `<p>Account <output id="login-hint">${escape(q.get("login_hint") ?? "")}</output></p>` +
        `<a href="${escape(allow)}">Sign in</a> <a href="${escape(deny)}">Cancel</a>`,
      "text/html; charset=utf-8",
    );
  }

  const oauth = path.match(/^\/api\/v1\/auth\/oauth\/([a-z]+)\/(start|callback)$/);
  if (req.method === "GET" && oauth) {
    const [, provider, step] = oauth;
    if (!PROVIDERS.has(provider)) return problem(res, 404, "not_found");
    if (step === "start") {
      const next = safeNext(q.get("next") ?? "");
      const intent = q.get("intent") ?? "login";
      if (next === null || (intent !== "login" && intent !== "link")) return problem(res, 400, "invalid_request");
      if (intent === "link" && !req.headers.authorization?.startsWith("Bearer at_")) return problem(res, 401, "unauthenticated");
      const state = token();
      states.set(state, { provider, next, remember: q.get("remember") === "true", intent });
      return redirect(res, `${SELF}/fake-provider/authorize?${new URLSearchParams({ provider, state })}`);
    }
    const state = q.get("state") ?? "";
    const st = states.get(state);
    states.delete(state);
    if (!st || st.provider !== provider) return redirect(res, `${UI_URL}/sign-in?error=oauth_state_mismatch`);
    if (q.get("error")) return redirect(res, `${UI_URL}/sign-in?error=oauth_denied`);
    if (st.intent === "link") {
      if ((q.get("code") ?? "").startsWith("taken_")) return redirect(res, `${UI_URL}/sign-in?error=oauth_identity_taken`);
      identities.push({
        id: randomUUID(),
        provider,
        email: "you@example.com",
        name: "Fake User",
        username: provider === "github" ? "fake-user" : "",
        avatar_url: "",
        created_at: new Date().toISOString(),
        last_login_at: null,
      });
      const back = new URL(st.next, UI_URL);
      back.searchParams.set("linked", provider);
      return redirect(res, back.href);
    }
    // Every fake sign-in is a new user: identity sends them to onboarding unless `next` says otherwise.
    const code = issueHandoff(st.next === "/" ? "/onboarding/welcome" : st.next);
    // Like identity, the handoff echoes the remember choice of the start URL.
    Object.assign(handoffs.get(code) as object, { remember: st.remember });
    return redirect(res, `${UI_URL}/auth/callback?${new URLSearchParams({ code })}`);
  }

  if (req.method === "GET" && path === "/fake-provider/authorize") {
    const provider = q.get("provider") ?? "";
    const state = q.get("state") ?? "";
    const back = `${SELF}/api/v1/auth/oauth/${encodeURIComponent(provider)}/callback`;
    const allow = `${back}?${new URLSearchParams({ code: `prov_${token()}`, state })}`;
    const deny = `${back}?${new URLSearchParams({ error: "access_denied", state })}`;
    const taken = `${back}?${new URLSearchParams({ code: `taken_${token()}`, state })}`;
    return send(
      res,
      200,
      `<!doctype html><title>Fake ${escape(provider)}</title><h1>Fake ${escape(provider)} consent</h1>` +
        `<a href="${escape(allow)}">Authorize</a> <a href="${escape(taken)}">Use a taken account</a> <a href="${escape(deny)}">Deny</a>`,
      "text/html; charset=utf-8",
    );
  }

  if (req.method === "POST" && path === "/api/v1/auth/handoff") {
    const { code } = await readBody(req);
    const answer = typeof code === "string" ? handoffs.get(code) : undefined;
    if (!answer) return problem(res, 401, "invalid_token");
    handoffs.delete(code as string);
    return send(res, 200, answer);
  }
  if (req.method === "POST" && path === "/api/v1/auth/2fa/exchange") {
    const { pre_auth_token: raw, code, backup_code: backup } = await readBody(req);
    if ((typeof code === "string") === (typeof backup === "string")) return problem(res, 400, "invalid_request");
    const pre = typeof raw === "string" ? preAuths.get(raw) : undefined;
    if (!pre) return problem(res, 401, "invalid_token");
    pre.attempts++;
    const ok =
      typeof code === "string"
        ? totpValid(pre.secret, code)
        : pre.backupCodes.delete(normalizeBackup(String(backup)));
    if (!ok) {
      if (pre.attempts >= PRE_AUTH_MAX_ATTEMPTS) {
        preAuths.delete(raw as string);
        return problem(res, 429, "too_many_attempts");
      }
      return problem(res, 401, "invalid_code");
    }
    preAuths.delete(raw as string);
    return send(res, 200, bundle(pre.next));
  }
  if (req.method === "POST" && path === "/api/v1/auth/logout") return send(res, 204);
  if (req.method === "GET" && path === "/api/v1/users/me/context") {
    if (!req.headers.authorization?.startsWith("Bearer at_")) return problem(res, 401, "unauthenticated");
    // An access token whose session was revoked still reads a context here (as an owner).
    const user = userByAccess.get(req.headers.authorization.slice("Bearer ".length));
    return send(res, 200, context(user ?? randomUUID()));
  }
  const invite = path.match(/^\/api\/v1\/auth\/invitations\/([^/]+)(\/accept)?$/);
  if (invite) {
    const inv = INVITES[decodeURIComponent(invite[1])];
    if (invite[2] && req.method === "POST") {
      const user = signedInUser(req);
      if (!user) return problem(res, 401, "unauthenticated");
      if (!inv) return problem(res, 401, "invalid_token");
      if (inv.expired) return problem(res, 410, "invite_expired");
      if (inv.email !== profile.email) return problem(res, 403, "invite_email_mismatch");
      const joined = !joinedGlobex.has(user);
      joinedGlobex.add(user);
      if (inv.project) joinedCheckout.add(user);
      return send(res, 200, { org: { id: GLOBEX.id, slug: GLOBEX.slug, name: GLOBEX.name, role: GLOBEX.role }, joined });
    }
    if (!invite[2] && req.method === "GET") {
      if (!inv) return problem(res, 401, "invalid_token");
      if (inv.expired) return problem(res, 410, "invite_expired");
      return send(res, 200, {
        org: { name: GLOBEX.name, slug: GLOBEX.slug },
        inviter_name: "Olive Owner",
        email_masked: inv.masked,
        role: "member",
        expires_at: new Date(Date.now() + 7 * 86_400_000).toISOString(),
        ...(inv.project ? { projects: [{ name: CHECKOUT.name, role: CHECKOUT.role }] } : {}),
      });
    }
  }
  if (req.method === "GET" && path === "/api/v1/users/me/invitations") {
    const user = signedInUser(req);
    if (!user) return problem(res, 401, "unauthenticated");
    return send(
      res,
      200,
      (myInvitesByUser.get(user) ?? [])
        .filter((i) => !i.accepted)
        .map(({ id, org_slug, org_name, role, invited_by_name, expires_at }) => ({ id, org_slug, org_name, role, invited_by_name, expires_at })),
    );
  }
  const acceptMine = req.method === "POST" ? path.match(/^\/api\/v1\/users\/me\/invitations\/([^/]+)\/accept$/) : null;
  if (acceptMine) {
    const user = signedInUser(req);
    if (!user) return problem(res, 401, "unauthenticated");
    const inv = (myInvitesByUser.get(user) ?? []).find((i) => i.id === decodeURIComponent(acceptMine[1]));
    // An invitation to another address, or none, is not found; one already used is not pending.
    if (!inv) return problem(res, 404, "not_found");
    if (inv.accepted) return problem(res, 409, "invitation_not_pending");
    inv.accepted = true;
    return send(res, 200, { id: `org_${inv.org_slug}`, slug: inv.org_slug, name: inv.org_name, role: inv.role, created_at: new Date().toISOString() });
  }
  if (req.method === "PATCH" && path === "/api/v1/users/me/onboarding") {
    const user = signedInUser(req);
    if (!user) return problem(res, 401, "unauthenticated");
    const { step, answers = {}, completed, ...rest } = await readBody(req);
    const valid =
      Object.keys(rest).length === 0 &&
      (completed === undefined || typeof completed === "boolean") &&
      (step === undefined || (typeof step === "string" && /^[a-z][a-z0-9_-]{0,31}$/.test(step))) &&
      typeof answers === "object" &&
      answers !== null &&
      !Array.isArray(answers) &&
      Object.entries(answers).every(([k, v]) => {
        const rule = ONBOARDING_ANSWERS[k];
        return rule !== undefined && typeof v === "string" && rule.test(v);
      });
    if (!valid) return problem(res, 422, "invalid_request");
    const given = answers as Record<string, unknown>;
    if (given.org_slug === "unavailable") return problem(res, 503, "unavailable");
    const progress = onboardingOf(user);
    const saved = {
      step: typeof step === "string" ? step : progress.step,
      completed: typeof completed === "boolean" ? completed : progress.completed,
      answers: { ...progress.answers, ...given },
    };
    onboardingByUser.set(user, saved);
    return send(res, 200, { ...saved, completed_at: saved.completed ? new Date().toISOString() : null });
  }
  if (path === "/api/v1/users/me" || path.startsWith("/api/v1/users/me/email/")) {
    if (!req.headers.authorization?.startsWith("Bearer at_")) return problem(res, 401, "unauthenticated");
    const me = () => context(signedInUser(req) ?? randomUUID()).user;
    if (req.method === "GET" && path === "/api/v1/users/me") return send(res, 200, me());
    if (req.method === "PATCH" && path === "/api/v1/users/me") {
      const { name, preferences } = await readBody(req);
      if (name === undefined && preferences === undefined) return problem(res, 400, "invalid_request");
      if (name !== undefined && (typeof name !== "string" || name.trim().length > 120)) return problem(res, 400, "invalid_request");
      if (preferences !== undefined) {
        const user = signedInUser(req);
        const { home, ...rest } = (preferences ?? {}) as Record<string, unknown>;
        if (!user) return problem(res, 401, "unauthenticated");
        if (Object.keys(rest).length > 0 || typeof home !== "string" || !HOME_SCREENS.has(home)) return problem(res, 400, "invalid_request");
        preferencesByUser.set(user, { ...preferencesOf(user), home });
      }
      if (typeof name === "string") profile.name = name.trim();
      return send(res, 200, me());
    }
    if (req.method === "DELETE" && path === "/api/v1/users/me") {
      if (profile.soleOwner) return problem(res, 409, "owner_transfer_required");
      return send(res, 200, { delete_after: new Date(Date.now() + 30 * 86_400_000).toISOString() });
    }
    if (req.method === "POST" && path === "/api/v1/users/me/email/change") {
      const { new_email: email } = await readBody(req);
      if (typeof email !== "string" || !email.includes("@") || email.toLowerCase() === profile.email) {
        return problem(res, 400, "invalid_request");
      }
      if (email.toLowerCase() === "taken@example.com") return problem(res, 409, "email_taken");
      profile.pendingEmail = email.toLowerCase();
      return send(res, 202, { pending_email: profile.pendingEmail, expires_at: new Date(Date.now() + 900_000).toISOString() });
    }
    if (req.method === "POST" && path === "/api/v1/users/me/email/confirm") {
      const { code } = await readBody(req);
      if (!profile.pendingEmail || code !== "123456") return problem(res, 400, "invalid_code");
      profile.email = profile.pendingEmail;
      profile.pendingEmail = null;
      return send(res, 200, me());
    }
  }
  if (req.method === "POST" && path === "/__fake/profile") {
    const body = await readBody(req);
    Object.assign(profile, PROFILE_DEFAULTS, { pendingEmail: null });
    if (typeof body.name === "string") profile.name = body.name;
    if (typeof body.email === "string") profile.email = body.email;
    if (typeof body.sole_owner === "boolean") profile.soleOwner = body.sole_owner;
    return send(res, 200, { ok: true });
  }
  if (req.method === "GET" && path === "/api/v1/orgs/slug-available") {
    if (!signedInUser(req)) return problem(res, 401, "unauthenticated");
    const slug = q.get("slug") ?? "";
    if (!ORG_SLUG.test(slug)) return problem(res, 422, "invalid_request");
    const available = !orgSlugTaken(slug) || slug === RACE_SLUG;
    return send(res, 200, { available, suggestions: available ? [] : orgSlugSuggestions(slug) });
  }
  if (req.method === "POST" && path === "/api/v1/orgs") {
    const user = signedInUser(req);
    if (!user) return problem(res, 401, "unauthenticated");
    const { name, slug } = await readBody(req);
    const label = typeof name === "string" ? name.trim() : "";
    if (!label || label.length > 100 || typeof slug !== "string" || !ORG_SLUG.test(slug)) return problem(res, 422, "invalid_request");
    if (orgSlugTaken(slug)) {
      return send(res, 409, { status: 409, title: "slug_taken", code: "slug_taken", suggestions: orgSlugSuggestions(slug) }, "application/problem+json");
    }
    const org = { id: `org_${randomUUID()}`, slug, name: label, role: "owner", owner: user };
    createdOrgs.set(slug, org);
    return send(res, 201, { id: org.id, slug, name: label, role: "owner", created_at: new Date().toISOString() });
  }
  if (req.method === "GET" && path === "/api/v1/projects/slug-available") {
    if (!signedInUser(req)) return problem(res, 401, "unauthenticated");
    const slug = q.get("slug") ?? "";
    if (!ORG_SLUG.test(slug)) return problem(res, 422, "invalid_request");
    const available = !projectSlugTaken(slug) || slug === RACE_SLUG;
    return send(res, 200, { available, suggestions: available ? [] : projectSlugSuggestions(slug) });
  }
  const orgProjects = req.method === "POST" ? path.match(/^\/api\/v1\/orgs\/([^/]+)\/projects$/) : null;
  if (orgProjects) {
    const user = signedInUser(req);
    if (!user) return problem(res, 401, "unauthenticated");
    const org = context(user).orgs.find((o) => o.slug === orgProjects[1]);
    if (!org || org.role === "viewer") return problem(res, 403, "forbidden");
    if (org.slug === PROJECT_FAIL_ORG) return problem(res, 500, "internal_error");
    if (org.slug === PROJECT_TAKEN_ORG) {
      return send(res, 409, { status: 409, title: "slug_taken", code: "slug_taken", suggestions: ["first-free"] }, "application/problem+json");
    }
    const { name, slug, environments = ["production"] } = await readBody(req);
    const label = typeof name === "string" ? name.trim() : "";
    const envs = Array.isArray(environments) ? [...new Set(environments)] : null;
    if (
      !label ||
      label.length > 100 ||
      typeof slug !== "string" ||
      !ORG_SLUG.test(slug) ||
      !envs ||
      envs.length > 20 ||
      !envs.every((e) => typeof e === "string" && ENV_NAME.test(e))
    ) {
      return problem(res, 422, "invalid_request");
    }
    if (projectSlugTaken(slug)) {
      return send(res, 409, { status: 409, title: "slug_taken", code: "slug_taken", suggestions: projectSlugSuggestions(slug) }, "application/problem+json");
    }
    const project = { id: `prj_${randomUUID()}`, slug, name: label, environments: (envs as string[]).toSorted(), org: org.slug, owner: user };
    createdProjects.set(slug, project);
    return send(res, 201, {
      id: project.id,
      slug,
      name: label,
      org_id: org.id,
      org_slug: org.slug,
      role: org.role,
      environments: project.environments,
      created_at: new Date().toISOString(),
    });
  }
  const orgOne = req.method === "GET" || req.method === "DELETE" ? path.match(/^\/api\/v1\/orgs\/([^/]+)$/) : null;
  if (orgOne) {
    const user = signedInUser(req);
    if (!user) return problem(res, 401, "unauthenticated");
    const org = context(user).orgs.find((o) => o.slug === orgOne[1]);
    if (!org) return problem(res, 404, "not_found");
    if (req.method === "GET") {
      return send(res, 200, { id: org.id, slug: org.slug, name: org.name, role: org.role, allowed_domains: [], domain_join: false });
    }
    const created = createdOrgs.get(org.slug);
    if (!created || created.owner !== user) return problem(res, 403, "forbidden");
    createdOrgs.delete(org.slug);
    return send(res, 204);
  }
  const ssoPath = path.match(/^\/api\/v1\/orgs\/([^/]+)\/sso(\/test)?$/);
  if (ssoPath) return orgSSO(req, res, ssoPath[1], ssoPath[2] !== undefined);
  const orgPath = path.match(/^\/api\/v1\/orgs\/([^/]+)\/(members|transfer-ownership|invitations)(?:\/([^/]+)(\/resend)?)?$/);
  if (orgPath) return orgs(req, res, orgPath[1], orgPath[2], orgPath[3], orgPath[4] !== undefined);
  // shop itself (#820), for its repository link: `GET|PATCH|DELETE /projects/shop` are served with
  // the rest of the project settings (#805, `projectSettings`). A change needs `project.update`,
  // and a refused link answers invalid_request with the reason.
  if (req.method === "POST" && path === "/__fake/repository") {
    shopRepository = null;
    return send(res, 204);
  }
  // shop's deny list (#599). Like the API: another project answers forbidden, saving needs
  // `project.update`, and a pattern that does not compile answers invalid_request naming it.
  // shop's LLM content switch (P8.3): saving needs `project.update`, like the API.
  const aiContentPath = path.match(/^\/api\/v1\/projects\/([^/]+)\/ai-content$/);
  if (aiContentPath) {
    const user = signedInUser(req);
    if (!user) return problem(res, 401, "unauthenticated");
    if (decodeURIComponent(aiContentPath[1]) !== PROJECT) return problem(res, 404, "not_found");
    if (req.method === "PUT") {
      if (!capabilitiesOf(user).includes("project.update")) return problem(res, 403, "forbidden");
      const body = await readBody(req);
      if (typeof body.store !== "boolean") return problem(res, 422, "validation_failed");
      shopStoresAiContent = body.store;
    } else if (req.method !== "GET") return problem(res, 404, "not_found");
    return send(res, 200, { store: shopStoresAiContent, org_store: true, stored: shopStoresAiContent });
  }
  const privacyPath = path.match(/^\/api\/v1\/projects\/([^/]+)\/privacy-policy$/);
  if (privacyPath) {
    const user = signedInUser(req);
    if (!user) return problem(res, 401, "unauthenticated");
    if (decodeURIComponent(privacyPath[1]) !== PROJECT) return problem(res, 403, "forbidden");
    if (req.method === "GET") return send(res, 200, privacyPolicyOf());
    if (req.method !== "PUT") return problem(res, 404, "not_found");
    if (!capabilitiesOf(user).includes("project.update")) return problem(res, 403, "forbidden");
    const body = await readBody(req);
    const saved = { mask_query_params: [] as string[], mask_headers: [] as string[], mask_body_fields: [] as string[], updated_at: new Date().toISOString() };
    for (const field of ["mask_query_params", "mask_headers", "mask_body_fields"] as const) {
      const list = body[field] ?? [];
      if (!Array.isArray(list) || list.length > 50) return problem(res, 422, "validation_failed");
      for (const [i, raw] of list.entries()) {
        const pat = String(raw).trim();
        if (pat === "" || saved[field].includes(pat)) continue;
        try {
          new RegExp(pat, "i");
        } catch {
          return send(res, 400, { status: 400, title: "invalid_request", code: "invalid_request", detail: `${field}[${i}]: not a valid RE2 pattern` }, "application/problem+json");
        }
        saved[field].push(pat);
      }
    }
    privacyPolicy = saved;
    return send(res, 200, privacyPolicyOf());
  }
  // shop's AI price overrides (P9.1). Like the API: another project answers not_found, writes
  // need capture.manage, the same provider/model/operation/day twice answers conflict.
  const pricePath = path.match(/^\/api\/v1\/projects\/([^/]+)\/ai\/(price-overrides|price-catalog)(?:\/([^/]+))?$/);
  if (pricePath) {
    const user = signedInUser(req);
    if (!user) return problem(res, 401, "unauthenticated");
    if (decodeURIComponent(pricePath[1]) !== PROJECT) return problem(res, 404, "not_found");
    if (pricePath[2] === "price-catalog") {
      const words = (url.searchParams.get("q") ?? "").toLowerCase().split(/\s+/).filter(Boolean);
      const hits = PRICE_CATALOG.filter((m) => words.every((w) => `${m.provider} ${m.model} ${m.operation}`.includes(w)));
      return send(res, 200, { source: "litellm@fake", generated: "2026-12-01", matches: hits.length, models: hits.slice(0, Number(url.searchParams.get("limit") ?? 25)) });
    }
    const id = pricePath[3];
    if (req.method === "GET" && !id) return send(res, 200, { overrides: [...priceOverrides].sort((a, b) => `${a.provider}/${a.model}`.localeCompare(`${b.provider}/${b.model}`)) });
    if (!capabilitiesOf(user).includes("capture.manage")) return problem(res, 403, "forbidden");
    const at = priceOverrides.findIndex((o) => o.id === id);
    if (req.method === "DELETE" && id) {
      if (at < 0) return problem(res, 404, "not_found");
      priceOverrides.splice(at, 1);
      return send(res, 204);
    }
    if ((req.method === "POST" && !id) || (req.method === "PUT" && id)) {
      if (id && at < 0) return problem(res, 404, "not_found");
      const body = await readBody(req);
      const row = {
        id: id ?? randomUUID(),
        provider: String(body.provider ?? "").trim().toLowerCase(),
        model: String(body.model ?? "").trim().toLowerCase(),
        operation: String(body.operation ?? ""),
        kind: body.kind === "price" ? "price" : "discount",
        discount_pct: body.kind === "price" ? null : Number(body.discount_pct),
        ...(body.kind === "price" ? { rates: body.rates } : {}),
        effective_from: (body.effective_from as string | undefined) || null,
        note: String(body.note ?? ""),
        created_by: user,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      };
      if (priceOverrides.some((o, i) => i !== at && o.provider === row.provider && o.model === row.model && o.operation === row.operation && o.effective_from === row.effective_from)) {
        return problem(res, 409, "conflict");
      }
      if (id) priceOverrides[at] = row;
      else priceOverrides.push(row);
      return send(res, id ? 200 : 201, row);
    }
    return problem(res, 404, "not_found");
  }
  if (req.method === "POST" && path === "/__fake/price-overrides") {
    const body = await readBody(req);
    priceOverrides = (body.overrides as Record<string, unknown>[] | undefined) ?? [];
    return send(res, 204);
  }
  if (req.method === "POST" && path === "/__fake/health-checks") {
    const body = await readBody(req);
    healthChecks = (body.checks as Record<string, unknown>[] | undefined) ?? [];
    healthCheckEvents = (body.events as Record<string, Record<string, unknown>[]> | undefined) ?? {};
    return send(res, 204);
  }
  // shop's health checks (#608). Like the API: another project answers forbidden and a URL to a
  // private address answers 422 with the API's detail.
  const hcPath = path.match(/^\/api\/v1\/projects\/([^/]+)\/alerts\/health-checks(?:\/([^/]+)(\/events)?)?$/);
  if (hcPath) {
    const user = signedInUser(req);
    if (!user) return problem(res, 401, "unauthenticated");
    if (decodeURIComponent(hcPath[1]) !== PROJECT) return problem(res, 403, "forbidden");
    const id = hcPath[2] ? decodeURIComponent(hcPath[2]) : null;
    if (!id && req.method === "GET") return send(res, 200, { health_checks: healthChecks });
    if (!id && req.method === "POST") {
      const body = await readBody(req);
      const host = (() => {
        try {
          return new URL(String(body.url)).hostname;
        } catch {
          return "";
        }
      })();
      if (/^(localhost|127\.|10\.|192\.168\.|169\.254\.)/.test(host)) {
        return send(res, 422, { status: 422, title: "Unprocessable Entity", detail: "url must point to a public address" }, "application/problem+json");
      }
      const now = new Date().toISOString();
      const check = {
        id: randomUUID(), app_id: body.app_id, environment: body.environment, url: body.url, expected_status: body.expected_status ?? 200,
        enabled: true, status: "up", status_since: now, checked_at: null, created_by: null, created_at: now, updated_at: now,
      };
      healthChecks.push(check);
      return send(res, 201, check);
    }
    const found = healthChecks.find((c) => c.id === id);
    if (!found) return problem(res, 404, "not_found");
    if (hcPath[3] && req.method === "GET") return send(res, 200, { events: healthCheckEvents[id as string] ?? [] });
    if (!hcPath[3] && req.method === "DELETE") {
      healthChecks = healthChecks.filter((c) => c.id !== id);
      return send(res, 204);
    }
    return problem(res, 404, "not_found");
  }
  if (req.method === "POST" && path === "/__fake/privacy") {
    privacyPolicy = null;
    return send(res, 204);
  }
  const keysPath = path.match(/^\/api\/v1\/projects\/([^/]+)\/api-keys(?:\/([^/]+)(\/access|\/rotate)?)?$/);
  if (keysPath) {
    const user = signedInUser(req);
    if (!user) return problem(res, 401, "unauthenticated");
    // Like the API: a project the user cannot see answers forbidden. Projects created in
    // onboarding (#333) have keys too; the fake keeps one list per user.
    const keysProject = decodeURIComponent(keysPath[1]);
    if (keysProject !== PROJECT && createdProjects.get(keysProject)?.owner !== user) return problem(res, 403, "forbidden");
    const list = apiKeys.get(user) ?? [];
    const allowed = (action: string) => capabilitiesOf(user).includes(action);
    const sub = keysPath[2];
    if (req.method === "GET" && sub === undefined) return send(res, 200, list);
    if (req.method === "POST" && sub === undefined) {
      if (!allowed("api_keys.create")) return problem(res, 403, "forbidden");
      // A sensitive action (#793): a sign-in older than the window answers reauth_required.
      if (totps.get(bearerOf(req))?.stale) return problem(res, 403, "reauth_required");
      const { name, scopes, expires_at: expires, can_create_apps: canCreate, app_ids: appIds, environments: envs, rate_limit_per_minute: rate } = await readBody(req);
      const label = typeof name === "string" ? name.trim() : "";
      const picked = Array.isArray(scopes) ? scopes.map(String) : [];
      const valid = picked.length > 0 && picked.every((s) => s === "ingest" || s === "read") && new Set(picked).size === picked.length;
      const when = typeof expires === "string" ? Date.parse(expires) : undefined;
      if (!label || label.length > 100 || !valid || (when !== undefined && !(when > Date.now()))) return problem(res, 400, "invalid_request");
      const limited = Array.isArray(appIds) ? appIds.map(String) : null;
      if (limited && (limited.length === 0 || !limited.every((id) => shopApps.some((a) => a.id === id)))) return problem(res, 400, "invalid_request");
      const raw = `apl_live_${token()}`;
      const created: FakeApiKey = {
        id: randomUUID(),
        name: label,
        prefix: raw.slice(0, 16),
        scopes: ["ingest", "read"].filter((s) => picked.some((p) => p === s)),
        can_create_apps: picked.includes("ingest") && !limited && canCreate !== false,
        app_ids: picked.includes("ingest") ? limited : null,
        apps_seen: [],
        created_at: new Date().toISOString(),
        expires_at: when === undefined ? null : new Date(when).toISOString(),
        last_used_at: null,
        revoked_at: null,
        created_by: { id: user, name: "Fake User" },
        environments: Array.isArray(envs) && envs.length > 0 ? envs.map(String) : null,
        last_used_ip: null,
        last_used_sdk: null,
        rate_limit_per_minute: typeof rate === "number" ? rate : null,
        rotated_from: null,
        rotated_to: null,
      };
      apiKeys.set(user, [created, ...list]);
      rawKeys.set(raw, { project: keysProject, id: created.id, user });
      return send(res, 201, { ...created, key: raw });
    }
    if (req.method === "POST" && sub !== undefined && keysPath[3] === "/rotate") {
      if (!allowed("api_keys.create")) return problem(res, 403, "forbidden");
      if (totps.get(bearerOf(req))?.stale) return problem(res, 403, "reauth_required");
      const { overlap } = await readBody(req);
      const window = ROTATE_OVERLAP_MS[String(overlap)];
      if (window === undefined) return problem(res, 400, "invalid_request");
      const found = list.find((k) => k.id === decodeURIComponent(sub));
      if (!found) return problem(res, 410, "api_key_gone");
      const now = Date.now();
      if (found.revoked_at || found.rotated_to || (found.expires_at && Date.parse(found.expires_at) <= now)) return problem(res, 409, "key_not_active");
      const raw = `apl_live_${token()}`;
      const next: FakeApiKey = {
        ...found,
        id: randomUUID(),
        prefix: raw.slice(0, 16),
        apps_seen: [],
        created_at: new Date(now).toISOString(),
        expires_at: null,
        last_used_at: null,
        last_used_ip: null,
        last_used_sdk: null,
        created_by: { id: user, name: "Fake User" },
        rotated_from: found.id,
        rotated_to: null,
      };
      const end = now + window;
      found.expires_at = new Date(found.expires_at ? Math.min(end, Date.parse(found.expires_at)) : end).toISOString();
      found.rotated_to = next.id;
      apiKeys.set(user, [next, ...list]);
      rawKeys.set(raw, { project: keysProject, id: next.id, user });
      return send(res, 201, { ...next, key: raw, previous: found });
    }
    if (req.method === "PUT" && sub !== undefined && keysPath[3] === "/access") {
      if (!allowed("api_keys.create")) return problem(res, 403, "forbidden");
      const found = list.find((k) => k.id === decodeURIComponent(sub));
      if (!found || found.revoked_at) return problem(res, 410, "api_key_gone");
      const { can_create_apps: canCreate, app_ids: appIds } = await readBody(req);
      const limited = Array.isArray(appIds) ? appIds.map(String) : null;
      if (typeof canCreate !== "boolean" || (limited && (limited.length === 0 || !limited.every((id) => shopApps.some((a) => a.id === id))))) return problem(res, 400, "invalid_request");
      found.app_ids = limited;
      found.can_create_apps = limited ? false : canCreate;
      return send(res, 200, found);
    }
    if (req.method === "DELETE" && sub !== undefined && !keysPath[3]) {
      if (!allowed("api_keys.revoke")) return problem(res, 403, "forbidden");
      const found = list.find((k) => k.id === decodeURIComponent(sub));
      if (!found) return problem(res, 410, "api_key_gone");
      found.revoked_at ??= new Date().toISOString();
      return send(res, 204);
    }
    return problem(res, 404, "not_found");
  }
  const statusPath = path.match(/^\/api\/v1\/projects\/([^/]+)\/ingest-status$/);
  if (statusPath && req.method === "GET") {
    const user = signedInUser(req);
    if (!user) return problem(res, 401, "unauthenticated");
    const slug = decodeURIComponent(statusPath[1]);
    if (slug !== PROJECT && createdProjects.get(slug)?.owner !== user) return problem(res, 403, "forbidden");
    const got = ingested.get(slug);
    return send(res, 200, { received: Boolean(got), first_at: got?.first_at ?? null, last_at: got?.last_at ?? null, count_1h: got?.count ?? 0 });
  }
  if (req.method === "POST" && path === "/v1/requests") {
    // The edge's v1 contract (internal/ingest): the key in X-API-Key, `{requests: [...]}` each with
    // an app_id, method and path; `{accepted}` back. Errors are `{error, detail}`.
    const holder = rawKeys.get(String(req.headers["x-api-key"] ?? "").trim());
    const revoked = holder && apiKeys.get(holder.user)?.find((k) => k.id === holder.id)?.revoked_at;
    if (!holder || revoked) return send(res, 401, { error: "authentication_error", detail: "Authentication required" });
    const { requests } = await readBody(req);
    const list = Array.isArray(requests) ? (requests as Record<string, unknown>[]) : [];
    const valid = list.length > 0 && list.every((r) => typeof r.app_id === "string" && r.app_id && typeof r.method === "string" && typeof r.path === "string");
    if (!valid) return send(res, 422, { error: "validation_error", detail: "app_id, method and path are required" });
    const now = new Date().toISOString();
    const was = ingested.get(holder.project);
    ingested.set(holder.project, { first_at: was?.first_at ?? now, last_at: now, count: (was?.count ?? 0) + list.length });
    const rows = ingestedRows.get(holder.project) ?? [];
    for (const r of list) {
      const raw = String(r.path);
      rows.unshift({
        timestamp: now,
        method: String(r.method).toUpperCase(),
        path: raw.split("?")[0].replace(/\/\d+(?=\/|$)/g, "/{id}"),
        raw_path: raw,
        status_code: typeof r.status_code === "number" ? r.status_code : 200,
        response_time_ms: typeof r.response_time_ms === "number" ? r.response_time_ms : 0,
        environment: typeof r.environment === "string" ? r.environment : "production",
        consumer_id: "",
        consumer_name: "",
        trace_id: randomUUID().replaceAll("-", ""),
      });
    }
    ingestedRows.set(holder.project, rows);
    return send(res, 200, { accepted: list.length });
  }
  // shop's apps with their origin and lifecycle (apps come from the SDK). Reads need a view of the
  // project; writes need `capture.manage`, like the API.
  const managedPath = path.match(/^\/api\/v1\/projects\/([^/]+)\/(apps|app-rejections)(?:\/([^/]+)(?:\/(archive|restore|acknowledge|merge))?)?$/);
  if (managedPath) {
    const user = signedInUser(req);
    if (!user) return problem(res, 401, "unauthenticated");
    if (decodeURIComponent(managedPath[1]) !== PROJECT) return problem(res, 404, "not_found");
    if (managedPath[2] === "app-rejections") {
      if (req.method !== "GET") return problem(res, 404, "not_found");
      return send(res, 200, { days: Number(url.searchParams.get("days") ?? 7), available: true, rejections: appRejectionSeed });
    }
    const [, , , rawId, verb] = managedPath;
    if (rawId === undefined) {
      if (req.method !== "GET") return problem(res, 404, "not_found");
      return send(res, 200, { apps: shopApps.map(managedApp) });
    }
    if (!capabilitiesOf(user).includes("capture.manage")) return problem(res, 403, "forbidden");
    const index = shopApps.findIndex((a) => a.id === decodeURIComponent(rawId));
    if (index < 0) return problem(res, 404, "not_found");
    const app = shopApps[index];
    const now = managedApp(app, index);
    const set = (patch: Record<string, unknown>) => {
      app.managed = { ...app.managed, ...patch };
    };
    const refuse = (code: string, detail: string) => send(res, code === "slug_taken" ? 409 : 400, { status: 400, title: code, code, detail }, "application/problem+json");
    const DEFAULT_REFUSED = "The default app receives records that name no app; it cannot be archived, merged or deleted.";
    if (req.method === "PATCH" && !verb) {
      const { name } = await readBody(req);
      const label = typeof name === "string" ? name.trim() : "";
      if (!label || label.length > 100) return problem(res, 400, "invalid_request");
      app.name = label;
      return send(res, 204);
    }
    if (req.method === "DELETE" && !verb) {
      if (now.is_default) return refuse("invalid_request", DEFAULT_REFUSED);
      const t = Date.now();
      set({ state: "deleted", deleted_at: new Date(t).toISOString(), restorable_until: new Date(t + 30 * 86_400_000).toISOString() });
      return send(res, 204);
    }
    if (req.method === "POST" && verb === "archive") {
      if (now.is_default) return refuse("invalid_request", DEFAULT_REFUSED);
      set({ state: "archived", archived_at: new Date().toISOString(), new: false });
      return send(res, 204);
    }
    if (req.method === "POST" && verb === "restore") {
      if (now.state === "active") return refuse("invalid_request", "The app is active; only archived, merged or deleted apps can be restored.");
      set({ state: "active", archived_at: null, deleted_at: null, restorable_until: null, merged_into: null, merged_into_slug: null });
      return send(res, 204);
    }
    if (req.method === "POST" && verb === "acknowledge") {
      set({ new: false, acknowledged_at: new Date().toISOString() });
      return send(res, 204);
    }
    if (req.method === "POST" && verb === "merge") {
      if (now.is_default) return refuse("invalid_request", DEFAULT_REFUSED);
      const { into } = await readBody(req);
      const target = shopApps.find((a) => a.id === into);
      if (!target || target.id === app.id || !isActive(target)) return refuse("invalid_request", "Pick an active app other than this one.");
      set({ state: "merged", merged_into: target.id, merged_into_slug: target.slug, archived_at: new Date().toISOString(), new: false });
      return send(res, 204);
    }
    return problem(res, 404, "not_found");
  }
  // shop's apps and their capture policies (#598). Like the API, an app in a project the user
  // cannot view answers 404; saving needs `capture.manage`.
  if (req.method === "GET" && path === "/api/v1/project") {
    const user = signedInUser(req);
    if (!user) return problem(res, 401, "unauthenticated");
    if (url.searchParams.get("project") !== PROJECT) return problem(res, 404, "not_found");
    return send(res, 200, { org: { id: "org_acme", slug: "acme", name: "Acme" }, project: { id: "prj_shop", slug: PROJECT, name: "Shop" }, apps: shopApps.filter(isActive).map(({ id, slug, name }) => ({ id, slug, name })), environments: ["production"] });
  }
  const appPath = path.match(/^\/api\/v1\/apps\/([^/]+)\/(capture-policy|metadata)$/);
  if (appPath) {
    const user = signedInUser(req);
    if (!user) return problem(res, 401, "unauthenticated");
    const app = shopApps.find((a) => a.id === decodeURIComponent(appPath[1]));
    if (!app) return problem(res, 404, "not_found");
    if (appPath[2] === "metadata" && req.method === "GET") return send(res, 200, { app_id: app.id, environments: appReports.get(app.id) ?? [] });
    if (appPath[2] === "capture-policy" && req.method === "GET") return send(res, 200, capturePolicyOf(app));
    if (appPath[2] === "capture-policy" && req.method === "PUT") {
      if (!capabilitiesOf(user).includes("capture.manage")) return problem(res, 403, "forbidden");
      const body = await readBody(req);
      const flags = ["enabled", "capture_headers", "capture_request_body", "capture_response_body"];
      const rate = body.sample_rate;
      const cap = body.max_payload_bytes ?? null;
      const valid =
        flags.every((f) => typeof body[f] === "boolean") &&
        typeof rate === "number" &&
        rate >= 0 &&
        rate <= 1 &&
        (cap === null || (typeof cap === "number" && Number.isInteger(cap) && cap >= 1 && cap <= 1_048_576));
      if (!valid) return problem(res, 422, "validation_failed");
      if (Math.round((rate as number) * 10_000) / 10_000 !== rate) return problem(res, 400, "invalid_request");
      capturePolicies.set(app.id, {
        ...Object.fromEntries(flags.map((f) => [f, body[f]])),
        sample_rate: rate,
        max_payload_bytes: cap,
        // Omitted keeps the stored resources, like the server.
        ...(body.resources ? { resources: body.resources } : {}),
        updated_at: new Date().toISOString(),
        updated_by: user,
      });
      return send(res, 200, capturePolicyOf(app));
    }
    return problem(res, 404, "not_found");
  }
  // Project usage (#819): the same seeded edge counters as ingest-stats, summed over shop's apps.
  // A seeded day may carry `rejected_by` ({reason: n}), `environments` ({env: n}) and `bytes`.
  if (req.method === "GET" && path === `/api/v1/projects/${PROJECT}/usage`) {
    if (!signedInUser(req)) return problem(res, 401, "unauthenticated");
    if (shopApps.some((a) => appIngest.get(a.id) === "off")) return problem(res, 503, "unavailable");
    if (usageError) return problem(res, 500, "internal");
    const days = Math.min(30, Math.max(1, Number(url.searchParams.get("days") ?? 30)));
    const keys = ["accepted", "rejected", "truncated", "masked"] as const;
    type Sum = Record<(typeof keys)[number], number> & { reasons: Record<string, number> };
    const zero = (): Sum => ({ accepted: 0, rejected: 0, truncated: 0, masked: 0, reasons: {} });
    const addDay = (s: Sum, d: Record<string, unknown>) => {
      for (const k of keys) s[k] += Number(d[k] ?? 0);
      const by = (d.rejected_by ?? {}) as Record<string, number>;
      let named = 0;
      for (const [r, n] of Object.entries(by)) {
        s.reasons[r] = (s.reasons[r] ?? 0) + n;
        named += n;
      }
      const rest = Number(d.rejected ?? 0) - named;
      if (rest > 0) s.reasons.unspecified = (s.reasons.unspecified ?? 0) + rest;
    };
    const counts = (s: Sum) => ({
      accepted: s.accepted,
      rejected: s.rejected,
      truncated: s.truncated,
      masked: s.masked,
      rejected_by_reason: Object.entries(s.reasons)
        .map(([reason, records]) => ({ reason, records }))
        .sort((a, b) => b.records - a.records || a.reason.localeCompare(b.reason)),
    });
    const daily = Array.from({ length: days }, zero);
    const bytes = Array.from({ length: days }, () => 0);
    const total = zero();
    const envs: Record<string, number> = {};
    let rejectedToday = 0;
    const apps = shopApps.map((app) => {
      const seeded = (appIngest.get(app.id) ?? []) as Record<string, unknown>[];
      const sum = zero();
      for (let i = 0; i < days; i++) {
        const d = seeded[seeded.length - days + i] ?? {};
        addDay(daily[i], d);
        addDay(sum, d);
        addDay(total, d);
        bytes[i] += Number(d.bytes ?? 0);
        for (const [env, n] of Object.entries((d.environments ?? {}) as Record<string, number>)) envs[env] = (envs[env] ?? 0) + n;
        if (i === days - 1) {
          const by = (d.rejected_by ?? {}) as Record<string, number>;
          rejectedToday += (by.records_per_minute ?? 0) + (by.bytes_per_day ?? 0);
        }
      }
      return { app_id: app.id, app: app.slug, ...counts(sum) };
    });
    apps.sort((a, b) => b.accepted - a.accepted);
    const bytesToday = bytes[days - 1];
    return send(res, 200, {
      project: PROJECT,
      days,
      totals: counts(total),
      bytes: bytes.reduce((n, b) => n + b, 0),
      daily: daily.map((d, i) => ({
        date: new Date(Date.now() - (days - 1 - i) * 86_400_000).toISOString().slice(0, 10),
        ...counts(d),
        bytes: bytes[i],
      })),
      apps,
      environments: Object.entries(envs)
        .map(([environment, accepted]) => ({ environment, accepted }))
        .sort((a, b) => b.accepted - a.accepted || a.environment.localeCompare(b.environment)),
      quota: {
        ...usageQuota,
        bytes_today: bytesToday,
        bytes_today_ratio: usageQuota.bytes_per_day > 0 ? bytesToday / usageQuota.bytes_per_day : null,
        rejected_today: rejectedToday,
      },
    });
  }
  // An app's ingest health (#602): the edge's counters per UTC day and its status's SDK counters.
  const healthPath = path.match(/^\/api\/v1\/apps\/([^/]+)\/(ingest-stats|status)$/);
  if (healthPath && req.method === "GET") {
    const user = signedInUser(req);
    if (!user) return problem(res, 401, "unauthenticated");
    if (url.searchParams.get("project") !== PROJECT) return problem(res, 404, "not_found");
    const app = shopApps.find((a) => a.id === decodeURIComponent(healthPath[1]));
    if (!app) return problem(res, 404, "not_found");
    if (healthPath[2] === "ingest-stats") {
      const seeded = appIngest.get(app.id) ?? [];
      if (seeded === "off") return problem(res, 503, "unavailable");
      const days = Number(url.searchParams.get("days") ?? 7);
      const zero = { accepted: 0, rejected: 0, truncated: 0, masked: 0 };
      const keys = Object.keys(zero) as (keyof typeof zero)[];
      // A seeded day may carry `sdk_dropped` ([{signal, reason, records}], #927): the day gets their
      // sum, the app the list summed over the days, most records first.
      type Drop = { signal: string; reason: string; records: number };
      const dropped = new Map<string, Drop>();
      const daily = Array.from({ length: days }, (_, i) => {
        const date = new Date(Date.now() - (days - 1 - i) * 86_400_000).toISOString().slice(0, 10);
        const fromEnd = days - 1 - i;
        const { sdk_dropped: drops, ...day } = (seeded[seeded.length - 1 - fromEnd] ?? {}) as Record<string, unknown>;
        let sum = 0;
        for (const d of (Array.isArray(drops) ? drops : []) as Drop[]) {
          const k = `${d.signal}|${d.reason}`;
          const cur = dropped.get(k) ?? { signal: d.signal, reason: d.reason, records: 0 };
          cur.records += d.records;
          dropped.set(k, cur);
          sum += d.records;
        }
        return { date, ...zero, ...day, sdk_dropped: sum };
      });
      const totals = Object.fromEntries(keys.map((k) => [k, daily.reduce((n, d) => n + Number(d[k]), 0)]));
      const sdk_dropped = [...dropped.values()].sort((a, b) => b.records - a.records);
      return send(res, 200, { app_id: app.id, app: app.slug, days, totals, daily, sdk_dropped });
    }
    if (queryDown.has(PROJECT)) return problem(res, 503, "unavailable");
    const stats = appSdkStats.get(app.id);
    return send(res, 200, {
      app_id: app.id,
      app: app.slug,
      status: stats ? "reporting" : "never",
      last_seen_at: stats ? new Date().toISOString() : null,
      environments: [],
      instances: [],
      sdks: [],
      sdk_stats: { instances: 0, queued_records: 0, sent_records: 0, failed_batches: 0, dropped_records: 0, drop_counts: {}, ...stats },
      ...(appResourceSeeds.has(app.id) ? { instances: resourceInstances(appResourceSeeds.get(app.id) as ResourcesSeed), next_cursor: null } : {}),
      ...appStatuses.get(app.id),
    });
  }
  // Runtime resources (M7, #1127): the seeded scenario's series and restart / OOM events.
  const resourcesPath = path.match(/^\/api\/v1\/apps\/([^/]+)\/(resources|instance-events)$/);
  if (resourcesPath && req.method === "GET") {
    const user = signedInUser(req);
    if (!user) return problem(res, 401, "unauthenticated");
    if (url.searchParams.get("project") !== PROJECT) return problem(res, 404, "not_found");
    const app = shopApps.find((a) => a.id === decodeURIComponent(resourcesPath[1]));
    if (!app) return problem(res, 404, "not_found");
    if (queryDown.has(PROJECT)) return problem(res, 503, "unavailable");
    const seed = appResourceSeeds.get(app.id);
    if (resourcesPath[2] === "instance-events") return send(res, 200, resourceEvents(seed, url.searchParams));
    const series = resourceSeries(seed, url.searchParams);
    if (!series) return problem(res, 422, "invalid_request");
    return send(res, 200, series);
  }
  if (req.method === "POST" && path === "/__fake/ingested") {
    // Test hook (#817): sets when the edge last stored data for a project, or forgets it (null).
    const { project, last_at } = await readBody(req);
    const slug = String(project ?? PROJECT);
    if (typeof last_at === "string") ingested.set(slug, { first_at: last_at, last_at, count: 1 });
    else ingested.delete(slug);
    return send(res, 204);
  }
  if (req.method === "POST" && path === "/__fake/apps") {
    // Test hook: replaces shop's apps, their saved policies, their SDK reports and health counters.
    const { apps, rejections, quota, usage } = await readBody(req);
    const list = Array.isArray(apps) ? (apps as Record<string, unknown>[]) : [];
    appRejectionSeed = Array.isArray(rejections) ? (rejections as Record<string, unknown>[]) : [];
    const q = (typeof quota === "object" && quota !== null ? quota : {}) as Record<string, unknown>;
    usageQuota = { records_per_minute: Number(q.records_per_minute ?? 0), bytes_per_day: Number(q.bytes_per_day ?? 0) };
    usageError = usage === "error";
    capturePolicies.clear();
    appReports.clear();
    appIngest.clear();
    appSdkStats.clear();
    appStatuses.clear();
    appTraffic.clear();
    appDeploys.clear();
    appResourceSeeds.clear();
    shopApps = list.length
      ? list.map((a) => ({ id: String(a.id ?? randomUUID()), slug: String(a.slug), name: String(a.name ?? a.slug), managed: typeof a.managed === "object" && a.managed !== null ? (a.managed as Record<string, unknown>) : undefined }))
      : [{ ...DEFAULT_APP }];
    list.forEach((a, i) => {
      const id = shopApps[i].id;
      if (typeof a.policy === "object" && a.policy !== null) capturePolicies.set(id, a.policy as Record<string, unknown>);
      if (Array.isArray(a.environments)) appReports.set(id, a.environments as Record<string, unknown>[]);
      if (a.ingest === "off" || Array.isArray(a.ingest)) appIngest.set(id, a.ingest as Record<string, unknown>[] | "off");
      if (typeof a.sdk_stats === "object" && a.sdk_stats !== null) appSdkStats.set(id, a.sdk_stats as Record<string, unknown>);
      if (typeof a.status === "object" && a.status !== null) appStatuses.set(id, a.status as Record<string, unknown>);
      if (typeof a.traffic === "object" && a.traffic !== null) appTraffic.set(id, a.traffic as { summary?: Record<string, unknown>; points?: unknown[]; endpoints?: unknown[] });
      if (Array.isArray(a.deploys)) appDeploys.set(id, a.deploys as Record<string, unknown>[]);
      if (typeof a.resources === "string") appResourceSeeds.set(id, { at: Date.now(), procs: resourceScenario(a.resources) });
    });
    return send(res, 204);
  }
  // Every app's traffic at once for the Apps overview (`GET /traffic/apps`): each app's
  // `/__fake/apps` traffic seed (summary, points) and status, zeros and "never" without them.
  if (req.method === "GET" && path === "/api/v1/traffic/apps") {
    if (!signedInUser(req)) return problem(res, 401, "unauthenticated");
    if (url.searchParams.get("project") !== PROJECT) return problem(res, 404, "not_found");
    if (queryDown.has(PROJECT)) return problem(res, 503, "unavailable");
    const range = url.searchParams.get("range") ?? "24h";
    const none = { requests: 0, client_errors: 0, server_errors: 0, error_rate: 0, p50_ms: 0, p95_ms: 0, p99_ms: 0, requests_per_minute: 0, apdex: null };
    // The worst Severity of each app's open Incidents (in env when given), as the query service reads it (ticket 32).
    const env = url.searchParams.get("env");
    const openIncidents = alertEvents.filter((e) => alertRules.some((r) => r.id === e.rule_id)).map(incidentOut).filter((i) => i.state !== "resolved" && (!env || i.environment === env));
    const apps = shopApps.map((app) => {
      const seed = appTraffic.get(app.id);
      const worst = SEVERITY_RANK.find((s) => openIncidents.some((i) => i.severity === s && i.apps.some((a) => a.id === app.id))) ?? null;
      const st = appStatuses.get(app.id) as Record<string, unknown> | undefined;
      const live = appSdkStats.has(app.id);
      const { range: _r, from: _f, to: _t, current_per_minute: _c, ...summary } = (seed?.summary ?? {}) as Record<string, unknown>;
      return {
        app_id: app.id,
        slug: app.slug,
        name: app.name,
        ...none,
        ...summary,
        points: seed?.points ?? [],
        open_incident_severity: worst,
        reporting: {
          status: live ? "reporting" : "never",
          last_seen_at: live ? new Date().toISOString() : null,
          environments: [],
          sdks: [],
          ...(st ? { status: st.status, last_seen_at: st.last_seen_at ?? null, environments: st.environments ?? [], sdks: st.sdks ?? [] } : {}),
        },
      };
    });
    return send(res, 200, { range, from: "", to: "", bucket_seconds: 1800, apps });
  }
  // One app's traffic for the Apps overview (#591) and the app's page (#995); same access rules as below.
  const appParam = url.searchParams.get("app") ?? "";
  const appEndpoints = path === "/api/v1/traffic/endpoints" && Array.isArray(appTraffic.get(appParam)?.endpoints);
  // An app without its own seed, in a project with a traffic seed (the Traffic page's App filter),
  // reads the project's seed narrowed to the app below, as the query role filters by app_id.
  const projectSeeded = trafficSeed.has(url.searchParams.get("project") ?? "");
  const appScoped =
    ((path === "/api/v1/traffic/summary" || path === "/api/v1/traffic/timeseries") && url.searchParams.has("app") && (appTraffic.has(appParam) || !projectSeeded)) || appEndpoints;
  if (req.method === "GET" && appScoped) {
    const user = signedInUser(req);
    if (!user) return problem(res, 401, "unauthenticated");
    if (url.searchParams.get("project") !== PROJECT) return problem(res, 404, "not_found");
    if (queryDown.has(PROJECT)) return problem(res, 503, "unavailable");
    const range = url.searchParams.get("range") ?? "24h";
    const seed = appTraffic.get(appParam);
    if (appEndpoints) return send(res, 200, { endpoints: (seed?.endpoints ?? []).slice(0, Number(url.searchParams.get("limit") ?? 100) || 100) });
    if (path === "/api/v1/traffic/timeseries") return send(res, 200, { range, bucket_seconds: 1800, points: seed?.points ?? [] });
    const none = { requests: 0, client_errors: 0, server_errors: 0, error_rate: 0, p50_ms: 0, p95_ms: 0, p99_ms: 0, requests_per_minute: 0, apdex: null };
    return send(res, 200, { range, from: "", to: "", ...none, ...seed?.summary });
  }
  // The Performance page's endpoints read (#595, `limit=500`) answers the `/__fake/performance`
  // seed when it has endpoints, so its tests never share the Traffic tests' seed.
  if (req.method === "GET" && path === "/api/v1/traffic/endpoints" && url.searchParams.get("limit") === "500") {
    const slug = url.searchParams.get("project") ?? "";
    const endpoints = performanceSeed.get(slug)?.endpoints;
    const user = signedInUser(req);
    if (endpoints && user && slug === PROJECT) {
      if (queryDown.has(slug) || performanceSeed.get(slug)?.down) return problem(res, 503, "unavailable");
      // `?app=` (#976) keeps that app's rows only.
      const app = url.searchParams.get("app");
      return send(res, 200, { endpoints: app ? (endpoints as Record<string, unknown>[]).filter((e) => e.app_id === app) : endpoints });
    }
  }
  // The traffic reads as seeded (#592), by environment; same access rules as below.
  if (req.method === "GET" && (path === "/api/v1/traffic/summary" || path === "/api/v1/traffic/endpoints" || path === "/api/v1/traffic/timeseries")) {
    const slug = url.searchParams.get("project") ?? "";
    const seeded = trafficSeed.get(slug);
    if (seeded || path === "/api/v1/traffic/timeseries") {
      const user = signedInUser(req);
      if (!user) return problem(res, 401, "unauthenticated");
      if (slug !== PROJECT && createdProjects.get(slug)?.owner !== user) return problem(res, 404, "not_found");
      if (queryDown.has(slug)) return problem(res, 503, "unavailable");
      const range = url.searchParams.get("range") ?? "24h";
      const env = url.searchParams.get("env") ?? "";
      const seed = narrowWindow(narrowTraffic(seeded?.[env] ?? seeded?.[""], url.searchParams), url.searchParams);
      if (path === "/api/v1/traffic/timeseries") return send(res, 200, { range, bucket_seconds: seed?.bucket_seconds ?? 900, points: seed?.points ?? [] });
      if (path === "/api/v1/traffic/endpoints") {
        // Endpoints excluded from metrics (#600) leave the list, as the query role does.
        const excluded = (e: Record<string, unknown>) => shopApps.some((a) => endpointSettings.get(`${a.id} ${String(e.method).toUpperCase()} ${String(e.path)}`)?.excluded === true);
        // `?app=` (#976) keeps that app's rows only.
        const app = url.searchParams.get("app");
        return send(res, 200, { endpoints: ((seed?.endpoints ?? []) as Record<string, unknown>[]).filter((e) => !excluded(e) && (!app || e.app_id === app)) });
      }
      return send(res, 200, { ...seed?.summary, range });
    }
  }
  if (req.method === "POST" && path === "/__fake/requests") {
    // Test hook: replaces what the request log reads answer for `project`.
    const b = await readBody(req);
    if (Array.isArray(b.rows)) requestsSeed.set(String(b.project), b.rows as Record<string, unknown>[]);
    else requestsSeed.delete(String(b.project));
    shopEnvironments = Array.isArray(b.environments) ? b.environments.map(String) : ["production"];
    return send(res, 204);
  }
  if (req.method === "POST" && path === "/__fake/traffic") {
    // Test hook: replaces what the traffic reads answer for `project`, per environment.
    const b = await readBody(req);
    const envs = (b.envs as Record<string, TrafficSeed> | undefined) ?? {};
    if (Object.keys(envs).length) trafficSeed.set(String(b.project), envs);
    else trafficSeed.delete(String(b.project));
    return send(res, 204);
  }
  // One endpoint's detail reads (#593), as seeded; same access rules as the traffic reads. Every
  // read is logged, so a test can tell which tabs read their data.
  const endpointRead = path.match(/^\/api\/v1\/endpoints\/([^/]+)\/([^/]+)\/(requests|errors|latency|transfer)$/);
  if (req.method === "GET" && endpointRead) {
    const user = signedInUser(req);
    if (!user) return problem(res, 401, "unauthenticated");
    const slug = url.searchParams.get("project") ?? "";
    if (slug !== PROJECT && createdProjects.get(slug)?.owner !== user) return problem(res, 404, "not_found");
    const method = decodeURIComponent(endpointRead[1]).toUpperCase();
    const route = decodeURIComponent(endpointRead[2]);
    const tab = endpointRead[3];
    endpointReads.push({ tab, method, path: route, query: Object.fromEntries([...url.searchParams].filter(([k]) => k !== "project")) });
    if (queryDown.has(slug)) return problem(res, 503, "unavailable");
    const range = url.searchParams.get("range") ?? "24h";
    // `?app=` (#976) answers that app's seed when there is one.
    const app = url.searchParams.get("app");
    const seeded = (app ? endpointSeed.get(`${slug} ${method} ${route} ${app}`)?.[tab] : undefined) ?? endpointSeed.get(`${slug} ${method} ${route}`)?.[tab];
    const empty: Record<string, unknown> = {
      requests: { summary: { requests: 0, successful: 0, client_errors: 0, server_errors: 0, requests_per_minute: 0 }, points: [], consumers: [] },
      errors: { summary: { requests: 0, client_errors: 0, server_errors: 0, client_error_rate: 0, server_error_rate: 0 }, points: [], statuses: [], validation_errors: [], exceptions: [] },
      latency: { summary: { requests: 0, avg_ms: 0, max_ms: 0, p50_ms: 0, p75_ms: 0, p90_ms: 0, p95_ms: 0, p99_ms: 0, apdex: null }, points: [], histogram: [] },
      transfer: { summary: { requests: 0, request_bytes: 0, response_bytes: 0, avg_request_bytes: 0, avg_response_bytes: 0 }, points: [], request_size_histogram: [], response_size_histogram: [] },
    };
    return send(res, 200, { method, path: route, range, from: "", to: "", bucket_seconds: 900, ...(seeded ?? (empty[tab] as object)) });
  }
  if (req.method === "POST" && path === "/__fake/endpoint") {
    // Test hook: what one endpoint's reads answer, by tab; forgets the read log and its settings.
    const b = await readBody(req);
    const key = `${String(b.project)} ${String(b.method).toUpperCase()} ${String(b.path)}`;
    const tabs = (b.tabs as Record<string, unknown> | undefined) ?? {};
    if (Object.keys(tabs).length) endpointSeed.set(key, tabs);
    else endpointSeed.delete(key);
    // Per app (#976): `apps: {<app id>: tabs}` answers the reads with that `?app=`.
    for (const k of [...endpointSeed.keys()]) if (k.startsWith(`${key} `)) endpointSeed.delete(k);
    for (const [appId, appTabs] of Object.entries((b.apps as Record<string, Record<string, unknown>> | undefined) ?? {})) endpointSeed.set(`${key} ${appId}`, appTabs);
    endpointReads.length = 0;
    // Only this endpoint's settings: spec files run in parallel and others keep theirs (#594).
    forgetSettings(String(b.method).toUpperCase(), String(b.path));
    return send(res, 204);
  }
  if (req.method === "GET" && path === "/__fake/orgs-created") return send(res, 200, { orgs: [...createdOrgs.keys()] });
  if (req.method === "GET" && path === "/__fake/endpoint-reads") return send(res, 200, { reads: endpointReads });
  // An endpoint's settings for an app (#593): the defaults until saved; saving needs `capture.manage`.
  const settingsPath = path.match(/^\/api\/v1\/apps\/([^/]+)\/endpoints\/([^/]+)\/([^/]+)\/settings$/);
  if (settingsPath) {
    const user = signedInUser(req);
    if (!user) return problem(res, 401, "unauthenticated");
    const app = shopApps.find((a) => a.id === decodeURIComponent(settingsPath[1]));
    if (!app) return problem(res, 404, "not_found");
    const method = decodeURIComponent(settingsPath[2]).toUpperCase();
    const route = decodeURIComponent(settingsPath[3]);
    const key = `${app.id} ${method} ${route}`;
    const out = () => ({
      app_id: app.id,
      method,
      path: route,
      expected_status_codes: [],
      latency_threshold_ms: null,
      excluded: false,
      updated_at: null,
      updated_by: null,
      ...endpointSettings.get(key),
    });
    if (req.method === "GET") return send(res, 200, out());
    if (req.method === "PUT") {
      if (!capabilitiesOf(user).includes("capture.manage")) return problem(res, 403, "forbidden");
      const body = await readBody(req);
      const codes = body.expected_status_codes ?? [];
      const threshold = body.latency_threshold_ms ?? null;
      const valid =
        typeof body.excluded === "boolean" &&
        Array.isArray(codes) &&
        codes.length <= 32 &&
        codes.every((c) => Number.isInteger(c) && c >= 100 && c <= 599) &&
        (threshold === null || (Number.isInteger(threshold) && (threshold as number) >= 1 && (threshold as number) <= 600_000));
      if (!valid) return problem(res, 422, "validation_failed");
      endpointSettings.set(key, {
        expected_status_codes: [...new Set(codes as number[])].sort((a, b) => a - b),
        latency_threshold_ms: threshold,
        excluded: body.excluded,
        updated_at: new Date().toISOString(),
        updated_by: user,
      });
      return send(res, 200, out());
    }
    return problem(res, 404, "not_found");
  }
  // Explore's facet counts (#1052), as `GET /requests/facets` answers them: the seeded rows inside
  // the window under every condition but the field's own, counted per value, most first.
  if (req.method === "GET" && path === "/api/v1/requests/facets") {
    const user = signedInUser(req);
    if (!user) return problem(res, 401, "unauthenticated");
    const slug = url.searchParams.get("project") ?? "";
    if (slug !== PROJECT && createdProjects.get(slug)?.owner !== user) return problem(res, 404, "not_found");
    if (queryDown.has(slug) || facetsDown.has(slug)) return problem(res, 503, "unavailable");
    const field = url.searchParams.get("field") ?? "";
    const col = { status: "status_code", method: "method", app: "app_id", env: "environment", path: "path", consumer: "consumer_id", consumer_group: "consumer_group" }[field];
    if (!col) return problem(res, 422, "validation_failed");
    const span = { "1h": 3600, "6h": 21600, "24h": 86400, "7d": 604800 }[url.searchParams.get("range") ?? "24h"] ?? 86400;
    const end = Date.now() + 60_000;
    const lo = Math.max(end - span * 1000, Date.parse(url.searchParams.get("from") ?? "") || 0);
    const hi = Math.min(end, Date.parse(url.searchParams.get("to") ?? "") || end);
    const search = (url.searchParams.get("search") ?? "").toLowerCase();
    const limit = Math.min(50, Number(url.searchParams.get("limit") ?? 50) || 50);
    const conds = fakeConds(url, field);
    const counts = new Map<string, { label: string; count: number }>();
    for (const r of requestsSeed.get(slug) ?? []) {
      const t = Date.parse(String(r.timestamp));
      if (t < lo || t >= hi || !condsMatch(r, conds)) continue;
      const value = String(r[col] ?? "");
      if (!value && (field === "consumer" || field === "consumer_group")) continue;
      const label = field === "consumer" ? String(r.consumer_name ?? "") : "";
      if (search && !(`${value} ${label}`.toLowerCase().includes(search))) continue;
      const cur = counts.get(value) ?? { label, count: 0 };
      counts.set(value, { label: cur.label || label, count: cur.count + 1 });
    }
    const offset = Math.max(0, Number(url.searchParams.get("offset") ?? 0) || 0);
    const all = [...counts.entries()]
      .map(([value, v]) => ({ value, label: v.label, count: v.count }))
      .sort((a, b) => b.count - a.count || a.value.localeCompare(b.value));
    const values = all.slice(offset, offset + limit);
    return send(res, 200, { field, values, has_more: all.length > offset + limit });
  }
  // The Explore timeline (#587), as `GET /requests/timeline` answers it: the seeded rows inside the
  // window (the range ending now, narrowed by from/to) counted per bucket by status class. The
  // bucket width follows internal/query's steps (at most 100 bars). `/__fake/timeline-down` makes
  // it alone answer 503.
  if (req.method === "GET" && path === "/api/v1/requests/timeline") {
    const user = signedInUser(req);
    if (!user) return problem(res, 401, "unauthenticated");
    const slug = url.searchParams.get("project") ?? "";
    if (slug !== PROJECT && createdProjects.get(slug)?.owner !== user) return problem(res, 404, "not_found");
    if (queryDown.has(slug) || timelineDown.has(slug)) return problem(res, 503, "unavailable");
    const span = { "1h": 3600, "6h": 21600, "24h": 86400, "7d": 604800 }[url.searchParams.get("range") ?? "24h"] ?? 86400;
    const end = Math.floor(Date.now() / 60_000) * 60_000 + 60_000;
    let lo = end - span * 1000;
    let hi = end;
    const from = Date.parse(url.searchParams.get("from") ?? "");
    const to = Date.parse(url.searchParams.get("to") ?? "");
    if (!Number.isNaN(from) && !Number.isNaN(to) && from >= to) return problem(res, 422, "validation_failed");
    if (!Number.isNaN(from)) lo = Math.max(lo, from);
    if (!Number.isNaN(to)) hi = Math.min(hi, to);
    hi = Math.max(hi, lo);
    const steps = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 10800, 21600, 43200, 86400];
    const named = { minute: 60, hour: 3600, day: 86400 }[url.searchParams.get("bucket") ?? ""];
    const step = named && (hi - lo) / 1000 <= named * 1440 ? named : (steps.find((s) => (hi - lo) / 1000 <= s * 100) ?? 86400);
    const conds = fakeConds(url);
    const status = (url.searchParams.get("status") ?? "").split(",").filter(Boolean);
    const method = (url.searchParams.get("method") ?? "").toUpperCase();
    const app = url.searchParams.get("app") ?? "";
    const rows = (requestsSeed.get(slug) ?? []).filter((r) => {
      const t = Date.parse(String(r.timestamp));
      return (
        t >= lo &&
        t < hi &&
        (!method || r.method === method) &&
        (!app || r.app_id === app) &&
        (!status.length || status.some((s) => (/^[1-5]xx$/.test(s) ? String(r.status_code)[0] === s[0] : String(r.status_code) === s))) &&
        condsMatch(r, conds)
      );
    });
    const buckets = [];
    for (let t = Math.floor(lo / 1000 / step) * step * 1000; t < hi; t += step * 1000) {
      const inside = rows.filter((r) => {
        const ts = Date.parse(String(r.timestamp));
        return ts >= t && ts < t + step * 1000;
      });
      const code = (r: Record<string, unknown>) => Number(r.status_code);
      buckets.push({
        ts: new Date(t).toISOString(),
        requests: inside.length,
        successful: inside.filter((r) => code(r) < 400).length,
        client_errors: inside.filter((r) => code(r) >= 400 && code(r) < 500).length,
        server_errors: inside.filter((r) => code(r) >= 500).length,
      });
    }
    return send(res, 200, { from: new Date(lo).toISOString(), to: new Date(hi).toISOString(), bucket_seconds: step, buckets });
  }
  // The Performance page's slowest requests (#1001): the `/__fake/performance` seed's `slowest`
  // rows, slowest first, narrowed by env and app and capped by limit; none without a seed.
  if (req.method === "GET" && path === "/api/v1/requests/slowest") {
    const user = signedInUser(req);
    if (!user) return problem(res, 401, "unauthenticated");
    const slug = url.searchParams.get("project") ?? "";
    if (slug !== PROJECT && createdProjects.get(slug)?.owner !== user) return problem(res, 404, "not_found");
    const seed = performanceSeed.get(slug);
    if (queryDown.has(slug) || seed?.down || seed?.slowestDown) return problem(res, 503, "unavailable");
    const env = url.searchParams.get("env");
    const app = url.searchParams.get("app");
    const limit = Number(url.searchParams.get("limit") ?? 10);
    const rows = ((seed?.slowest ?? []) as Record<string, unknown>[])
      .filter((r) => (!env || r.environment === env) && (!app || r.app_id === app))
      .sort((a, b) => Number(b.response_time_ms) - Number(a.response_time_ms))
      .slice(0, limit);
    return send(res, 200, { requests: rows });
  }
  // One request of the log (#588), as `GET /requests/{id}` answers it: the seeded row with that id
  // plus what its `detail` seeds (headers, bodies, validation errors, spans and logs).
  const requestDetail = path.match(/^\/api\/v1\/requests\/([^/]+)$/);
  if (req.method === "GET" && requestDetail) {
    const user = signedInUser(req);
    if (!user) return problem(res, 401, "unauthenticated");
    const slug = url.searchParams.get("project") ?? "";
    if (slug !== PROJECT && createdProjects.get(slug)?.owner !== user) return problem(res, 404, "not_found");
    if (queryDown.has(slug)) return problem(res, 503, "unavailable");
    const id = decodeURIComponent(requestDetail[1]);
    const found = (requestsSeed.get(slug) ?? []).find((r) => r.id === id);
    if (!found) return problem(res, 404, "not_found");
    const { detail, ...row } = found as Record<string, unknown> & {
      detail?: { request?: Record<string, unknown>; spans?: unknown[]; logs?: unknown[]; llm_calls?: unknown[]; llm_summary?: unknown };
    };
    const request = {
      span_id: "",
      user_agent: "",
      base_url: "",
      release: "",
      commit: "",
      request_headers: "",
      response_headers: "",
      request_body: "",
      response_body: "",
      attributes: {},
      validation_errors: [],
      ...row,
      ...detail?.request,
    };
    return send(res, 200, {
      request,
      spans: detail?.spans ?? [],
      logs: detail?.logs ?? [],
      llm_calls: detail?.llm_calls ?? [],
      ...(detail?.llm_summary ? { llm_summary: detail.llm_summary } : {}),
    });
  }
  // The errors dashboard (#594) over the seeded rows; same access rules as the traffic reads.
  // Expected status codes of an endpoint are left out, as internal/query/error_status.go does.
  const errorsStatus = path.match(/^\/api\/v1\/errors\/status(?:\/(\d{3}))?$/);
  if (req.method === "GET" && (errorsStatus || path === "/api/v1/errors")) {
    const user = signedInUser(req);
    if (!user) return problem(res, 401, "unauthenticated");
    const slug = url.searchParams.get("project") ?? "";
    if (slug !== PROJECT && createdProjects.get(slug)?.owner !== user) return problem(res, 404, "not_found");
    const seed = errorsSeed.get(slug) ?? { buckets: [], requests: [], rows: [], down: false };
    // Only its own `down` seed: `/__fake/query-down` is shared with spec files running in parallel.
    if (seed.down) return problem(res, 503, "unavailable");
    const range = url.searchParams.get("range") ?? "24h";
    const rows = seed.rows.filter((r) => !expectedFor(r.method, r.path, r.status_code));
    const requests = seed.requests.reduce((a, b) => a + b, 0);
    const lastSeen = (list: ErrorRow[]) => seed.buckets[Math.max(...list.map((r) => r.bucket))] ?? "";
    const firstSeen = (list: ErrorRow[]) => seed.buckets[Math.min(...list.map((r) => r.bucket))] ?? "";
    const sum = (list: ErrorRow[], f: (r: ErrorRow) => number = (r) => r.count) => list.reduce((a, r) => a + f(r), 0);
    const consumers = (list: ErrorRow[]) => new Set(list.filter((r) => r.consumer_id).map((r) => r.consumer_id)).size;
    const groupBy = <K,>(list: ErrorRow[], key: (r: ErrorRow) => K) => {
      const out = new Map<K, ErrorRow[]>();
      for (const r of list) out.set(key(r), [...(out.get(key(r)) ?? []), r]);
      return [...out.entries()];
    };
    const split = (n: number, list: ErrorRow[]) => {
      const client = sum(list.filter((r) => r.status_code < 500));
      const server = sum(list.filter((r) => r.status_code >= 500));
      return { requests: n, client_errors: client, server_errors: server, client_error_rate: n ? client / n : 0, server_error_rate: n ? server / n : 0 };
    };
    if (path === "/api/v1/errors") {
      const groups = groupBy(rows, (r) => `${r.method} ${r.path} ${r.status_code}`).map(([, list]) => ({
        method: list[0].method,
        path: list[0].path,
        status_code: list[0].status_code,
        count: sum(list),
        consumers: consumers(list),
        last_seen: lastSeen(list),
      }));
      return send(res, 200, { errors: groups.sort((a, b) => b.count - a.count) });
    }
    const frame = { range, from: seed.buckets[0] ?? "", to: "", bucket_seconds: 900 };
    if (errorsStatus && !errorsStatus[1]) {
      const statuses = groupBy(rows, (r) => r.status_code)
        .map(([code, list]) => ({
          status_code: code,
          count: sum(list),
          share: requests ? sum(list) / requests : 0,
          endpoints: new Set(list.map((r) => `${r.method} ${r.path}`)).size,
          consumers: consumers(list),
          first_seen: firstSeen(list),
          last_seen: lastSeen(list),
          // The only endpoint is named (#1002), as internal/query/error_status.go does.
          ...(new Set(list.map((r) => `${r.method} ${r.path}`)).size === 1 ? { endpoint: { method: list[0].method, path: list[0].path } } : {}),
        }))
        .sort((a, b) => b.count - a.count || a.status_code - b.status_code);
      return send(res, 200, {
        ...frame,
        summary: split(requests, rows),
        points: seed.buckets.map((ts, i) => ({ ts, ...split(seed.requests[i] ?? 0, rows.filter((r) => r.bucket === i)) })),
        series: statuses.map((st) => ({ status_code: st.status_code, counts: seed.buckets.map((_, i) => sum(rows.filter((r) => r.bucket === i && r.status_code === st.status_code))) })),
        statuses,
        ...(seed.previous ? { previous: seed.previous } : {}),
      });
    }
    const code = Number(errorsStatus?.[1]);
    if (code < 400 || code > 599) return problem(res, 422, "validation_failed");
    const match = rows.filter((r) => r.status_code === code);
    const occurrences = sum(match);
    const hours = { "1h": 1, "6h": 6, "24h": 24, "7d": 168 }[range] ?? 24;
    return send(res, 200, {
      ...frame,
      status_code: code,
      occurrences,
      requests,
      share: requests ? occurrences / requests : 0,
      per_hour: occurrences / hours,
      consumers: consumers(match),
      anonymous: sum(match.filter((r) => !r.consumer_id)),
      endpoints: new Set(match.map((r) => `${r.method} ${r.path}`)).size,
      first_seen: occurrences ? firstSeen(match) : null,
      last_seen: occurrences ? lastSeen(match) : null,
      points: seed.buckets.map((ts, i) => ({ ts, count: sum(match.filter((r) => r.bucket === i)) })),
      endpoint_breakdown: groupBy(match, (r) => `${r.method} ${r.path}`)
        .map(([, list]) => ({
          method: list[0].method,
          path: list[0].path,
          count: sum(list),
          consumers: consumers(list),
          last_seen: lastSeen(list),
          validation_errors: sum(list, (r) => r.validation_errors ?? 0),
          exceptions: sum(list, (r) => r.exceptions ?? 0),
        }))
        .sort((a, b) => b.count - a.count),
      consumer_breakdown: groupBy(
        match.filter((r) => r.consumer_id),
        (r) => r.consumer_id,
      )
        .map(([id, list]) => ({
          consumer_id: id,
          consumer_name: list[list.length - 1].consumer_name ?? "",
          count: sum(list),
          share: occurrences ? sum(list) / occurrences : 0,
          first_seen: firstSeen(list),
          last_seen: lastSeen(list),
        }))
        .sort((a, b) => b.count - a.count),
    });
  }
  if (req.method === "POST" && path === "/__fake/errors") {
    // Test hook: what the errors dashboard reads count for `project`; forgets the settings of its endpoints.
    const b = await readBody(req);
    errorsSeed.set(String(b.project), {
      buckets: (b.buckets as string[] | undefined) ?? [],
      requests: (b.requests as number[] | undefined) ?? [],
      rows: (b.rows as ErrorRow[] | undefined) ?? [],
      down: b.down === true,
      // The previous window's split (#1000), answered as `previous` as seeded.
      previous: b.previous ?? undefined,
    });
    for (const r of (b.rows as ErrorRow[] | undefined) ?? []) forgetSettings(r.method, r.path);
    return send(res, 204);
  }
  // The Performance page's report (#595): the seed, its Apdex scored like internal/query does
  // (satisfied <= T, tolerating <= 4T) over the seeded response times against the threshold of
  // shop's first app, so a saved threshold changes what the next read answers.
  if (req.method === "GET" && path === "/api/v1/traffic/latency") {
    const user = signedInUser(req);
    if (!user) return problem(res, 401, "unauthenticated");
    const slug = url.searchParams.get("project") ?? "";
    if (slug !== PROJECT && createdProjects.get(slug)?.owner !== user) return problem(res, 404, "not_found");
    const seed = performanceSeed.get(slug);
    if (queryDown.has(slug) || seed?.down) return problem(res, 503, "unavailable");
    const range = url.searchParams.get("range") ?? "24h";
    const empty = { requests: 0, avg_ms: 0, max_ms: 0, p50_ms: 0, p75_ms: 0, p90_ms: 0, p95_ms: 0, p99_ms: 0, apdex: null };
    const latency = seed?.latency ?? { summary: empty, points: [], histogram: [] };
    // `?app=` (#976) scores against that app's threshold.
    const t = appThresholds.get(url.searchParams.get("app") ?? shopApps[0]?.id ?? "") ?? 500;
    const samples = seed?.samples ?? [];
    const satisfied = samples.filter((ms) => ms <= t).length;
    const tolerating = samples.filter((ms) => ms > t && ms <= 4 * t).length;
    const apdex = samples.length ? Math.round(((satisfied + tolerating / 2) / samples.length) * 100) / 100 : null;
    const summary = { ...empty, ...(latency.summary as Record<string, unknown>), apdex };
    return send(res, 200, { range, from: "", to: "", bucket_seconds: 900, ...latency, summary });
  }
  if (req.method === "POST" && path === "/__fake/performance") {
    // Test hook: what the Performance report answers for `project`; forgets the app thresholds.
    const b = await readBody(req);
    if (b.latency) {
      performanceSeed.set(String(b.project), {
        latency: b.latency as Record<string, unknown>,
        samples: Array.isArray(b.samples_ms) ? (b.samples_ms as number[]) : [],
        endpoints: Array.isArray(b.endpoints) ? b.endpoints : undefined,
        slowest: Array.isArray(b.slowest) ? b.slowest : undefined,
        down: b.down === true,
        slowestDown: b.slowest_down === true,
      });
    } else performanceSeed.delete(String(b.project));
    appThresholds.clear();
    return send(res, 204);
  }
  // An app's repository and path mapping (Incidents v2 source links): saving needs `capture.manage`.
  const appRepositoryPath = path.match(/^\/api\/v1\/apps\/([^/]+)\/repository$/);
  if (appRepositoryPath && req.method === "PUT") {
    const user = signedInUser(req);
    if (!user) return problem(res, 401, "unauthenticated");
    const index = shopApps.findIndex((a) => a.id === decodeURIComponent(appRepositoryPath[1]));
    if (index < 0) return problem(res, 404, "not_found");
    if (!capabilitiesOf(user).includes("capture.manage")) return problem(res, 403, "forbidden");
    const body = await readBody(req);
    const checked = fakeRepositoryUrl(String(body.repository_url ?? ""));
    if (!checked.ok) return send(res, 422, { status: 422, title: "Unprocessable Entity", detail: checked.reason }, "application/problem+json");
    const app = shopApps[index];
    app.managed = { ...app.managed, repository_url: checked.url || null, path_from: String(body.path_from ?? ""), path_to: String(body.path_to ?? "") };
    return send(res, 200, { app_id: app.id, latency_threshold_ms: null, apdex_threshold_ms: 500, repository_url: checked.url || null, effective_repository_url: checked.url || shopRepository, path_from: app.managed.path_from, path_to: app.managed.path_to });
  }
  // An app's response time threshold (#595): null until saved; saving needs `capture.manage`.
  const appSettingsPath = path.match(/^\/api\/v1\/apps\/([^/]+)\/settings$/);
  if (appSettingsPath) {
    const user = signedInUser(req);
    if (!user) return problem(res, 401, "unauthenticated");
    const app = shopApps.find((a) => a.id === decodeURIComponent(appSettingsPath[1]));
    if (!app) return problem(res, 404, "not_found");
    const out = () => {
      const ms = appThresholds.get(app.id) ?? null;
      return { app_id: app.id, latency_threshold_ms: ms, apdex_threshold_ms: ms ?? 500 };
    };
    if (req.method === "GET") return send(res, 200, out());
    if (req.method === "PUT") {
      if (!capabilitiesOf(user).includes("capture.manage")) return problem(res, 403, "forbidden");
      const body = await readBody(req);
      const ms = body.latency_threshold_ms ?? null;
      if (ms !== null && !(Number.isInteger(ms) && (ms as number) >= 1 && (ms as number) <= 600_000)) return problem(res, 422, "validation_failed");
      if (ms === null) appThresholds.delete(app.id);
      else appThresholds.set(app.id, ms as number);
      return send(res, 200, out());
    }
    return problem(res, 404, "not_found");
  }
  // The query role's dashboard reads as a session (#295, #335): the project in `?project=`; a
  // project the user cannot view answers 404, as internal/query does.
  if (req.method === "GET" && (path === "/api/v1/requests" || path === "/api/v1/traffic/summary" || path === "/api/v1/traffic/endpoints")) {
    const user = signedInUser(req);
    if (!user) return problem(res, 401, "unauthenticated");
    const slug = url.searchParams.get("project") ?? "";
    if (slug !== PROJECT && createdProjects.get(slug)?.owner !== user) return problem(res, 404, "not_found");
    if (queryDown.has(slug)) return problem(res, 503, "unavailable");
    const rows = ingestedRows.get(slug) ?? [];
    if (path === "/api/v1/requests") {
      const limit = Math.min(500, Math.max(1, Number(url.searchParams.get("limit") ?? 100) || 100));
      const seeded = requestsSeed.get(slug);
      if (seeded) {
        // The Explore filters (#586): method, path and status (codes and classes) narrow the seed.
        const method = (url.searchParams.get("method") ?? "").toUpperCase();
        const route = url.searchParams.get("path") ?? "";
        // As internal/query (#983): a path that is not a route template also matches the raw URLs
        // containing it; a consumer filter matches the consumer's id or name.
        const template = /[{<]|\/:/.test(route);
        const consumer = url.searchParams.get("consumer_id") ?? "";
        const status = (url.searchParams.get("status") ?? "").split(",").filter(Boolean);
        const app = url.searchParams.get("app") ?? "";
        // The timeline's zoom and jump point (#587): from (inclusive) and to (exclusive).
        const from = Date.parse(url.searchParams.get("from") ?? "");
        const to = Date.parse(url.searchParams.get("to") ?? "");
        const conds = fakeConds(url);
        const matches = (r: Record<string, unknown>) =>
          condsMatch(r, conds) &&
          (Number.isNaN(from) || Date.parse(String(r.timestamp)) >= from) &&
          (Number.isNaN(to) || Date.parse(String(r.timestamp)) < to) &&
          (!method || r.method === method) &&
          (!route || r.path === route || (!template && String(r.raw_path ?? "").toLowerCase().includes(route.toLowerCase()))) &&
          (!consumer || r.consumer_id === consumer || r.consumer_name === consumer) &&
          (!app || r.app_id === app) &&
          (!status.length || status.some((t) => (/^[1-5]xx$/.test(t) ? String(r.status_code)[0] === t[0] : String(r.status_code) === t)));
        // A row's `detail` seeds the request drawer (#588); the log does not carry it.
        const listed = seeded.filter(matches).map(({ detail: _detail, ...r }) => r);
        // Pages like the API: an opaque cursor (an offset here) and next_cursor while rows remain.
        const cursor = url.searchParams.get("cursor") ?? "";
        const offset = cursor ? Number(Buffer.from(cursor, "base64url").toString().replace(/^r/, "")) : 0;
        if (cursor && !Number.isInteger(offset)) return problem(res, 422, "invalid_request");
        const next = offset + limit < listed.length ? Buffer.from(`r${offset + limit}`).toString("base64url") : "";
        return send(res, 200, { requests: listed.slice(offset, offset + limit), next_cursor: next });
      }
      return send(res, 200, { requests: rows.slice(0, limit) });
    }
    const p95 = (list: typeof rows) => {
      const sorted = list.map((r) => r.response_time_ms).sort((a, b) => a - b);
      return sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)] : 0;
    };
    const errs = (list: typeof rows, lo: number) => list.filter((r) => r.status_code >= lo && r.status_code < lo + 100).length;
    if (path === "/api/v1/traffic/endpoints") {
      const groups = new Map<string, typeof rows>();
      for (const r of rows) groups.set(`${r.method} ${r.path}`, [...(groups.get(`${r.method} ${r.path}`) ?? []), r]);
      const endpoints = [...groups.values()].map((g) => ({
        method: g[0].method,
        path: g[0].path,
        requests: g.length,
        client_errors: errs(g, 400),
        server_errors: errs(g, 500),
        error_rate: (errs(g, 400) + errs(g, 500)) / g.length,
        p50_ms: p95(g),
        p95_ms: p95(g),
      }));
      return send(res, 200, { endpoints });
    }
    const to = new Date();
    const range = url.searchParams.get("range") ?? "24h";
    return send(res, 200, {
      range,
      from: new Date(to.getTime() - 7 * 86_400_000).toISOString(),
      to: to.toISOString(),
      requests: rows.length,
      client_errors: errs(rows, 400),
      server_errors: errs(rows, 500),
      error_rate: rows.length ? (errs(rows, 400) + errs(rows, 500)) / rows.length : 0,
      p50_ms: p95(rows),
      p95_ms: p95(rows),
      p99_ms: p95(rows),
      requests_per_minute: rows.length / (7 * 24 * 60),
    });
  }
  // Issues of the Errors page (Incidents ticket 11): two fixed Issues of shop, same access rules as above.
  const issueMatch = /^\/api\/v1\/issues(?:\/([^/]+))?$/.exec(path);
  if (req.method === "GET" && issueMatch) {
    const user = signedInUser(req);
    if (!user) return problem(res, 401, "unauthenticated");
    if ((url.searchParams.get("project") ?? "") !== PROJECT) return problem(res, 404, "not_found");
    const buckets = Array.from({ length: 6 }, (_, i) => new Date(Date.UTC(2026, 10, 5, 10 + i)).toISOString());
    const issue = (id: string, title: string, culprit: string, series: number[], envs: [string, number][], regressed = false) => ({
      id, app_id: "11111111-1111-4111-8111-111111111111", app: "storefront", app_name: "storefront", source: "exception", title, culprit,
      fingerprint: "9f86d081884c7d65", fingerprint_version: 1, status: "unresolved", regressed, ...(regressed ? { regressed_at: "2026-11-05T14:00:00Z", regressed_in_release: "v6" } : {}),
      first_seen: "2026-11-05T10:00:00Z", last_seen: "2026-11-05T15:00:00Z", first_seen_release: "v4",
      occurrences: series.reduce((a, b) => a + b, 0), affected_consumers: 3, series,
      environments: envs.map(([name, n]) => ({ name, occurrences: n, range_occurrences: n, first_seen: "2026-11-05T10:00:00Z", last_seen: "2026-11-05T15:00:00Z" })),
    });
    const responseIssue = {
      ...issue("0a1b2c3d-0000-4000-8000-000000000003", "412 Insufficient disk space", "POST /uploads", [0, 0, 1, 3, 2, 0], [["production", 6]]),
      source: "response", first_seen_release: undefined, fingerprint: "aaaaaaaaaaaaaaaa", status_code: 412, example: "Insufficient disk space", server_caused: responseServerCaused,
      status: responseServerCaused === "rejected" ? "ignored" : "unresolved",
    };
    const wantedSource = url.searchParams.get("source") ?? "";
    const issues = [
      ...(wantedSource === "response" || issueMatch[1] ? [responseIssue] : []),
      // Only openable by id: a minified error whose source map was never uploaded.
      ...(issueMatch[1] ? [issue("0a1b2c3d-0000-4000-8000-000000000004", "Error: bad qty", "/app/dist/orders.min.js:u", [1, 0, 0, 0, 0, 0], [["production", 1]], true)] : []),
      ...(wantedSource === "response" ? [] : [issue("0a1b2c3d-0000-4000-8000-000000000001", "KeyError: order not found", "/app/orders.py:load", [0, 2, 5, 1, 0, 4], [["production", 9], ["staging", 3]]),
      issue("0a1b2c3d-0000-4000-8000-000000000002", "ValueError: bad qty", "/app/cart.py:add", [1, 0, 0, 0, 0, 0], [["production", 1]], true)]),
    ].map((i) => triaged(i));
    if (!issueMatch[1]) {
      const wanted = url.searchParams.get("status") ?? "";
      const shown = issues.filter((i) => (wanted ? i.status === wanted : i.status !== "ignored"));
      return send(res, 200, { range: "7d", from: buckets[0], to: buckets[5], bucket_seconds: 3600, buckets, issues: shown });
    }
    const found = issues.find((i) => i.id === issueMatch[1]);
    if (!found) return problem(res, 404, "not_found");
    // The server's frames: a raised exception with a library frame under its in-app one, and its cause. The second sample has none (an unread runtime), so it shows raw text.
    const mappedNodeStack = {
      runtime: "node",
      exceptions: [{ relation: "raised", type: "Error", message: "bad qty", frames: [
        { function: "loadOrder", file: "src/orders.ts", line: 3, column: 11, in_app: true, debug_id: "85314830-023f-4cf1-a267-535f4e37bb17", source_mapped: true },
        { function: "handler", file: "src/orders.ts", line: 9, column: 3, in_app: true, debug_id: "85314830-023f-4cf1-a267-535f4e37bb17", source_mapped: true },
      ] }],
    };
    // A minified Node stack whose Debug ID has no uploaded map.
    const unmappedNodeStack = {
      runtime: "node",
      exceptions: [{ relation: "raised", type: "Error", message: "bad qty", frames: [
        { function: "u", file: "/app/dist/orders.min.js", line: 1, column: 509, in_app: true, debug_id: "85314830-023f-4cf1-a267-535f4e37bb17", source_map_missing: true },
      ] }],
    };
    const stack = found.id.endsWith("0002") ? mappedNodeStack : found.id.endsWith("0004") ? unmappedNodeStack : {
      runtime: "python",
      exceptions: [
        { relation: "raised", type: "KeyError", message: "'x'", frames: [
          { function: "load", file: "/app/orders.py", line: 42, in_app: true, source: "raise KeyError(order_id)" },
          { function: "fetch", file: "/usr/lib/python3.12/site-packages/db.py", line: 7, in_app: false },
        ] },
        { relation: "cause", type: "LookupError", message: "77", frames: [{ function: "query", file: "/app/db_client.py", line: 9, in_app: true }] },
      ],
    };
    linkFrames(stack as { exceptions: { frames: { file?: string; line?: number; in_app: boolean; url?: string }[] }[] });
    const sample = (message: string, environment: string, withStack: boolean) => ({
      timestamp: "2026-11-05T15:00:00Z", environment, message, trace_id: "4bf92f3577b34da6a3ce929d0e0e4736", release: "1.4.0",
      stack_trace: withStack ? 'Traceback (most recent call last):\n  File "/app/orders.py", line 42, in load\n    raise KeyError(order_id)' : "goroutine 1 [running]:\nmain.load(0x1)",
      ...(withStack ? { stack } : {}),
      request: { method: "GET", path: "/orders/{id}", status_code: 500, consumer_id: "alice" },
    });
    return send(res, 200, { ...found, links: externalLinks.get(`issue:${found.id}`) ?? [], incidents: issueIncidents(found.id), suspect_commits: fakeSuspectCommits(found.id), from: buckets[0], to: buckets[5], bucket_seconds: 3600, buckets, stack, samples: [sample("KeyError: order 7 not found", "production", true), sample("KeyError: order 9 not found", "staging", false)] });
  }
  const issueLinksMatch = /^\/api\/v1\/projects\/shop\/issues\/([^/]+)\/links(?:\/([^/]+))?$/.exec(path);
  if (issueLinksMatch) {
    const user = signedInUser(req);
    if (!user) return problem(res, 401, "unauthenticated");
    const id = issueLinksMatch[1] ?? "";
    if (!id.startsWith("0a1b2c3d-0000-4000-8000-00000000000")) return problem(res, 404, "not_found");
    return fakeExternalLinks(req, res, user, `issue:${id}`, issueLinksMatch[2]);
  }
  if (req.method === "PUT" && path === "/api/v1/projects/shop/issues/server-caused") {
    const user = signedInUser(req);
    if (!user) return problem(res, 401, "unauthenticated");
    if (!capabilitiesOf(user).includes("incidents.respond")) return problem(res, 403, "forbidden");
    const { fingerprint, state } = await readBody(req);
    if (fingerprint !== "aaaaaaaaaaaaaaaa") return problem(res, 404, "not_found");
    if (state !== "confirmed" && state !== "rejected") return problem(res, 422, "invalid_request");
    responseServerCaused = state;
    return send(res, 200, { id: "0a1b2c3d-0000-4000-8000-000000000003", server_caused: state, status: state === "rejected" ? "ignored" : "unresolved" });
  }
  const triageMatch = /^\/api\/v1\/projects\/shop\/issues\/([^/]+)\/status$/.exec(path);
  if (req.method === "PUT" && triageMatch) {
    const user = signedInUser(req);
    if (!user) return problem(res, 401, "unauthenticated");
    if (!capabilitiesOf(user).includes("incidents.respond")) return problem(res, 403, "forbidden");
    const id = triageMatch[1] ?? "";
    if (!id.startsWith("0a1b2c3d-0000-4000-8000-00000000000")) return problem(res, 404, "not_found");
    const { status } = await readBody(req);
    if (status !== "unresolved" && status !== "resolved" && status !== "ignored") return problem(res, 422, "invalid_request");
    issueTriage.set(id, { status, by: "You", at: new Date().toISOString() });
    return send(res, 200, triaged({ id, status: "unresolved", regressed: false }));
  }
  // Deploys with their before/after numbers (#597), as seeded; same access rules as above.
  if (req.method === "GET" && path === "/api/v1/deploys/changes") {
    const user = signedInUser(req);
    if (!user) return problem(res, 401, "unauthenticated");
    const slug = url.searchParams.get("project") ?? "";
    if (slug !== PROJECT && createdProjects.get(slug)?.owner !== user) return problem(res, 404, "not_found");
    if (queryDown.has(slug)) return problem(res, 503, "unavailable");
    // An app seeded with its own deploys (#995) answers those for `?app=`.
    const own = slug === PROJECT ? appDeploys.get(url.searchParams.get("app") ?? "") : undefined;
    const all = (own ?? deployChanges.get(slug) ?? []).map((d, i) => ({ id: (i + 1).toString(16).padStart(16, "a"), ...(d as object) }));
    const offset = Number(url.searchParams.get("offset") ?? 0) || 0;
    const limit = Number(url.searchParams.get("limit") ?? 25) || 25;
    return send(res, 200, { window_minutes: 60, total: all.length, deploys: all.slice(offset, offset + limit) });
  }
  // Requests without a consumer and their top callers (#989), as seeded; same access rules as above.
  if (req.method === "GET" && (path === "/api/v1/ai/presence" || path === "/api/v1/ai/overview")) {
    const user = signedInUser(req);
    if (!user) return problem(res, 401, "unauthenticated");
    const slug = url.searchParams.get("project") ?? "";
    if (slug !== PROJECT && createdProjects.get(slug)?.owner !== user) return problem(res, 404, "not_found");
    if (queryDown.has(slug)) return problem(res, 503, "unavailable");
    const seeded = aiSeed.get(slug);
    if (path === "/api/v1/ai/presence") return send(res, 200, { has_calls: Boolean(seeded) });
    const none = { calls: 0, cost_nusd: 0, unpriced_calls: 0, input_tokens: 0, output_tokens: 0 };
    return send(res, 200, {
      range: url.searchParams.get("range") ?? "24h",
      from: "2026-11-05T10:00:00Z",
      to: "2026-11-06T10:00:00Z",
      totals: none,
      errors: 0,
      duration_p50_ms: null,
      duration_p95_ms: null,
      ttft_p95_ms: null,
      models: [],
      endpoints: [],
      unlinked: none,
      consumers: [],
      unpriced: [],
      pending: 0,
      ...seeded,
    });
  }
  if (req.method === "GET" && (path === "/api/v1/ai/calls" || path.startsWith("/api/v1/ai/calls/") || path === "/api/v1/ai/models")) {
    const user = signedInUser(req);
    if (!user) return problem(res, 401, "unauthenticated");
    const slug = url.searchParams.get("project") ?? "";
    if (slug !== PROJECT && createdProjects.get(slug)?.owner !== user) return problem(res, 404, "not_found");
    if (queryDown.has(slug)) return problem(res, 503, "unavailable");
    const window = { range: url.searchParams.get("range") ?? "24h", from: "2026-11-05T10:00:00Z", to: "2026-11-06T10:00:00Z" };
    if (path === "/api/v1/ai/models") return send(res, 200, { ...window, models: aiModelsSeed.get(slug) ?? [], more: 0 });
    const rows = aiCallsSeed.get(slug) ?? [];
    if (path !== "/api/v1/ai/calls") {
      const id = decodeURIComponent(path.slice("/api/v1/ai/calls/".length));
      const found = rows.find((r) => r.id === id);
      if (!found) return problem(res, 404, "not_found");
      const { request_id, content, ...call } = found;
      return send(res, 200, {
        call,
        request_id: typeof request_id === "string" ? request_id : "",
        content: content ?? { state: "none", messages: [], reply: null, truncated: false, expired: 0 },
      });
    }
    const f = (k: string) => url.searchParams.get(k) ?? "";
    const matched = rows.filter(
      (r) =>
        (!f("model") || (r.response_model || r.request_model) === f("model")) &&
        (!f("status") || r.status === f("status")) &&
        (!f("consumer") || r.consumer_id === f("consumer")) &&
        (!f("path") || r.path === f("path")) &&
        (!f("attribution") || r.attribution === f("attribution")),
    );
    const offset = Number(f("offset") || 0);
    const limit = Number(f("limit") || 50);
    return send(res, 200, { ...window, total: matched.length, calls: matched.slice(offset, offset + limit).map(({ request_id: _, content: __, ...r }) => r) });
  }
  if (req.method === "GET" && path === "/api/v1/ai/tools-agents") {
    const user = signedInUser(req);
    if (!user) return problem(res, 401, "unauthenticated");
    const slug = url.searchParams.get("project") ?? "";
    if (slug !== PROJECT && createdProjects.get(slug)?.owner !== user) return problem(res, 404, "not_found");
    if (queryDown.has(slug)) return problem(res, 503, "unavailable");
    const seeded = aiToolsAgentsSeed.get(slug) ?? { agents: [], tools: [] };
    return send(res, 200, { range: url.searchParams.get("range") ?? "24h", from: "2026-11-05T10:00:00Z", to: "2026-11-06T10:00:00Z", ...seeded });
  }
  if (req.method === "GET" && (path === "/api/v1/ai/sessions" || path.startsWith("/api/v1/ai/sessions/"))) {
    const user = signedInUser(req);
    if (!user) return problem(res, 401, "unauthenticated");
    const slug = url.searchParams.get("project") ?? "";
    if (slug !== PROJECT && createdProjects.get(slug)?.owner !== user) return problem(res, 404, "not_found");
    if (queryDown.has(slug)) return problem(res, 503, "unavailable");
    if (path !== "/api/v1/ai/sessions") {
      const thread = aiThreadsSeed.get(`${slug}\n${decodeURIComponent(path.slice("/api/v1/ai/sessions/".length))}`);
      return thread ? send(res, 200, thread) : problem(res, 404, "not_found");
    }
    const f = (k: string) => url.searchParams.get(k) ?? "";
    const rows = (aiSessionsSeed.get(slug) ?? []).filter(
      (r) => (!f("agent") || r.agent === f("agent")) && (!f("tool") || (r.tools as string[] | undefined)?.includes(f("tool"))),
    );
    const offset = Number(f("offset") || 0);
    const limit = Number(f("limit") || 50);
    return send(res, 200, { range: f("range") || "24h", from: "2026-11-05T10:00:00Z", to: "2026-11-06T10:00:00Z", total: rows.length, sessions: rows.slice(offset, offset + limit) });
  }
  if (req.method === "POST" && path === "/__fake/ai") {
    const b = await readBody(req);
    aiSessionsSeed.set(String(b.project), Array.isArray(b.sessions) ? (b.sessions as Record<string, unknown>[]) : []);
    for (const [key, thread] of Object.entries((b.threads as Record<string, Record<string, unknown>>) ?? {})) aiThreadsSeed.set(`${String(b.project)}\n${key}`, thread);
    aiCallsSeed.set(String(b.project), Array.isArray(b.calls) ? (b.calls as Record<string, unknown>[]) : []);
    aiModelsSeed.set(String(b.project), Array.isArray(b.models) ? b.models : []);
    aiToolsAgentsSeed.set(String(b.project), { agents: Array.isArray(b.agents) ? b.agents : [], tools: Array.isArray(b.tools) ? b.tools : [] });
    if (typeof b.overview === "object" && b.overview !== null) aiSeed.set(String(b.project), b.overview as Record<string, unknown>);
    else aiSeed.delete(String(b.project));
    return send(res, 204);
  }
  if (req.method === "GET" && path === "/api/v1/anonymous-callers") {
    const user = signedInUser(req);
    if (!user) return problem(res, 401, "unauthenticated");
    const slug = url.searchParams.get("project") ?? "";
    if (slug !== PROJECT && createdProjects.get(slug)?.owner !== user) return problem(res, 404, "not_found");
    if (queryDown.has(slug)) return problem(res, 503, "unavailable");
    const seeded = consumersSeed.get(slug)?.anonymous;
    const limit = Number(url.searchParams.get("limit") ?? 10) || 10;
    return send(res, 200, {
      range: url.searchParams.get("range") ?? "24h",
      from: "2026-11-05T10:00:00Z",
      to: "",
      totals: seeded?.totals ?? { requests: 0, successful: 0, client_errors: 0, server_errors: 0 },
      callers: (seeded?.callers ?? []).slice(0, limit),
    });
  }
  // Consumers (#596), as seeded, each with the SDK group it was seeded with (consumer_group); same
  // access rules as above. The list and the group roll-up search, sort and page like the API.
  const consumerPath = path.match(/^\/api\/v1\/(consumers|consumer-groups)(?:\/([^/]+))?$/);
  if (req.method === "GET" && consumerPath && !(consumerPath[1] === "consumer-groups" && consumerPath[2] !== undefined)) {
    const user = signedInUser(req);
    if (!user) return problem(res, 401, "unauthenticated");
    const slug = url.searchParams.get("project") ?? "";
    if (slug !== PROJECT && createdProjects.get(slug)?.owner !== user) return problem(res, 404, "not_found");
    if (queryDown.has(slug)) return problem(res, 503, "unavailable");
    const seed = consumersSeed.get(slug) ?? { summary: { consumers: 0, new: 0, returning: 0 }, points: [], consumers: [], details: {} };
    const range = url.searchParams.get("range") ?? "24h";
    const num = (k: string, d: number) => Number(url.searchParams.get(k) ?? d);
    const limit = num("limit", consumerPath[1] === "consumers" && consumerPath[2] !== undefined ? 50 : 100);
    const offset = num("offset", 0);
    const search = (url.searchParams.get("search") ?? "").toLowerCase();
    const sort = url.searchParams.get("sort") ?? "requests";
    const n = (r: Record<string, unknown>, k: string) => Number(r[k] ?? 0);
    const order = (rows: Record<string, unknown>[]) =>
      [...rows].sort((x, y) =>
        sort === "errors"
          ? n(y, "client_errors") + n(y, "server_errors") - (n(x, "client_errors") + n(x, "server_errors")) || n(y, "requests") - n(x, "requests")
          : sort === "last_seen"
            ? String(y.last_seen).localeCompare(String(x.last_seen))
            : sort === "consumers"
              ? n(y, "consumers") - n(x, "consumers") || n(y, "requests") - n(x, "requests")
              : n(y, "requests") - n(x, "requests"),
      );
    const page = <T,>(rows: T[]) => rows.slice(offset, offset + limit);
    if (consumerPath[1] === "consumer-groups") {
      const by = new Map<string, Record<string, unknown>>();
      for (const c of seed.consumers) {
        const g = String(c.consumer_group ?? "");
        if (!g || (search && !g.toLowerCase().includes(search))) continue;
        const cur = by.get(g) ?? { group: g, consumers: 0, requests: 0, successful: 0, client_errors: 0, server_errors: 0, last_seen: "", sparkline: [] as number[] };
        for (const k of ["requests", "successful", "client_errors", "server_errors"]) cur[k] = n(cur, k) + n(c, k);
        cur.consumers = n(cur, "consumers") + 1;
        if (String(c.last_seen) > String(cur.last_seen)) cur.last_seen = c.last_seen;
        cur.sparkline = ((c.sparkline as number[]) ?? []).map((v, i) => v + ((cur.sparkline as number[])[i] ?? 0));
        by.set(g, cur);
      }
      const all = order([...by.values()]);
      return send(res, 200, { range, from: "2026-11-05T10:00:00Z", to: "", bucket_seconds: 900, total: all.length, groups: page(all) });
    }
    if (consumerPath[2] !== undefined) {
      const id = decodeURIComponent(consumerPath[2]);
      const detail = seed.details[id];
      if (!detail) return problem(res, 404, "not_found");
      const recent = (k: string) => page((detail[k] as unknown[]) ?? []);
      return send(res, 200, { top_endpoints: [], ...detail, consumer_id: id, range, recent_requests: recent("recent_requests"), recent_errors: recent("recent_errors") });
    }
    const group = url.searchParams.get("group");
    // `?method=&path=` (the Consumers filter bar): the users who called that route (from their
    // seeded top endpoints), each with that route's requests.
    const method = (url.searchParams.get("method") ?? "").toUpperCase();
    const route = url.searchParams.get("path") ?? "";
    const routeLike = (url.searchParams.get("path_contains") ?? "").toLowerCase();
    const groupLike = (url.searchParams.get("group_contains") ?? "").toLowerCase();
    const status = (url.searchParams.get("status") ?? "").toLowerCase();
    // `?status=`: a user's requests of those classes (its split; a code takes a steady share of its class).
    const byStatus = (c: Record<string, unknown>): Record<string, unknown> | null => {
      if (!status) return c;
      let ok = 0;
      let ce = 0;
      let se = 0;
      for (const t of status.split(",")) {
        const part = /^[1-5]xx$/.test(t) ? 1 : 0.4;
        if (t[0] === "4") ce += n(c, "client_errors") * part;
        else if (t[0] === "5") se += n(c, "server_errors") * part;
        else if (t[0] === "2" || t[0] === "3") ok += n(c, "successful") * (t === "2xx" ? 0.96 : t === "3xx" ? 0.04 : part);
      }
      const requests = Math.round(ok + ce + se);
      return requests ? { ...c, requests, successful: Math.round(ok), client_errors: Math.round(ce), server_errors: Math.round(se) } : null;
    };
    // `?from=&to=` (a window picked on the chart): the seed's buckets inside it; each user keeps the
    // requests of those buckets (its sparkline lines up with the seed's points), errors in step.
    const wFrom = Date.parse(url.searchParams.get("from") ?? "");
    const wTo = Date.parse(url.searchParams.get("to") ?? "");
    const windowed = Number.isFinite(wFrom) && Number.isFinite(wTo) && wFrom < wTo;
    const inWindow = (seed.points as Record<string, unknown>[]).map((pt) => {
      const t = Date.parse(String(pt.ts));
      return !windowed || (t >= wFrom && t < wTo);
    });
    const byWindow = (c: Record<string, unknown>): Record<string, unknown> | null => {
      if (!windowed) return c;
      const spark = (c.sparkline as number[]) ?? [];
      const kept = spark.reduce((t, v, k) => t + (inWindow[k] ? v : 0), 0);
      if (kept <= 0) return null;
      const f = kept / Math.max(1, n(c, "requests"));
      return { ...c, requests: kept, successful: Math.round(n(c, "successful") * f), client_errors: Math.round(n(c, "client_errors") * f), server_errors: Math.round(n(c, "server_errors") * f), sparkline: spark.filter((_, k) => inWindow[k]) };
    };
    const byRoute = (c: Record<string, unknown>): Record<string, unknown> | null => {
      if (groupLike && !String(c.consumer_group ?? "").toLowerCase().includes(groupLike)) return null;
      if (!method && !route && !routeLike) return byStatus(c);
      const eps = ((seed.details[String(c.consumer_id)]?.top_endpoints as Record<string, unknown>[] | undefined) ?? []).filter(
        (e) => (!method || String(e.method).toUpperCase() === method) && (!route || e.path === route) && (!routeLike || String(e.path).toLowerCase().includes(routeLike)),
      );
      if (!eps.length) return null;
      const sum = (k: string) => eps.reduce((t, e) => t + n(e, k), 0);
      const f = sum("requests") / Math.max(1, n(c, "requests"));
      return byStatus({ ...c, requests: sum("requests"), successful: sum("successful"), client_errors: sum("client_errors"), server_errors: sum("server_errors"), sparkline: ((c.sparkline as number[]) ?? []).map((v) => Math.round(v * f)) });
    };
    const inGroup = seed.consumers.filter((c) => !group || c.consumer_group === group).flatMap((c) => {
      const w = byWindow(c);
      const r = w ? byRoute(w) : null;
      return r ? [r] : [];
    });
    const matched = order(inGroup.filter((c) => !search || String(c.consumer_id).toLowerCase().includes(search) || String(c.consumer_name).toLowerCase().includes(search)));
    const totals = { requests: 0, successful: 0, client_errors: 0, server_errors: 0 };
    for (const c of inGroup) for (const k of Object.keys(totals) as (keyof typeof totals)[]) totals[k] += n(c, k);
    const summary = group || method || route || routeLike || groupLike || status || windowed ? { consumers: inGroup.length, new: inGroup.filter((c) => c.new).length, returning: inGroup.filter((c) => !c.new).length } : seed.summary;
    const points = (seed.points as Record<string, unknown>[]).filter((_, k) => inWindow[k]);
    return send(res, 200, {
      range,
      from: String(points[0]?.ts ?? "2026-11-05T10:00:00Z"),
      to: "",
      bucket_seconds: 900,
      summary,
      totals,
      points,
      total: matched.length,
      consumers: page(matched),
      ...(seed.ai_totals ? { ai_totals: seed.ai_totals } : {}),
    });
  }
  if (req.method === "POST" && path === "/__fake/consumers") {
    // Test hook: replaces what the consumers reads answer for `project`.
    const b = await readBody(req);
    consumersSeed.set(String(b.project), {
      summary: b.summary ?? { consumers: 0, new: 0, returning: 0 },
      points: Array.isArray(b.points) ? b.points : [],
      consumers: Array.isArray(b.consumers) ? (b.consumers as Record<string, unknown>[]) : [],
      details: (b.details as Record<string, Record<string, unknown>>) ?? {},
      anonymous: typeof b.anonymous === "object" && b.anonymous !== null ? (b.anonymous as { totals: Record<string, number>; callers: unknown[] }) : undefined,
      ai_totals: typeof b.ai_totals === "object" && b.ai_totals !== null ? b.ai_totals : undefined,
    });
    return send(res, 204);
  }
  if (req.method === "POST" && path === "/__fake/deploys") {
    // Test hook: replaces what `GET /deploys/changes` answers for `project`.
    const { project, deploys } = await readBody(req);
    deployChanges.set(String(project), Array.isArray(deploys) ? deploys : []);
    return send(res, 204);
  }
  if (req.method === "POST" && path === "/__fake/sections") {
    const body = await readBody(req);
    sections = Object.fromEntries(SECTION_NAMES.map((name) => [name, body[name] === true])) as typeof sections;
    issueTriage.clear();
    responseServerCaused = "suggested";
    externalLinks.clear();
    resetRepoHost();
    return send(res, 204);
  }
  if (req.method === "POST" && path === "/__fake/query-down") {
    // Test hook: the query API answers 503 for `project` (#335's error state), or again normally.
    const { project, down } = await readBody(req);
    if (down) queryDown.add(String(project));
    else queryDown.delete(String(project));
    return send(res, 204);
  }
  if (req.method === "POST" && path === "/__fake/timeline-down") {
    // Test hook: only the Explore timeline (#587) answers 503 for `project`, or again normally.
    const { project, down } = await readBody(req);
    if (down) timelineDown.add(String(project));
    else timelineDown.delete(String(project));
    return send(res, 204);
  }
  if (req.method === "POST" && path === "/__fake/facets-down") {
    // Test hook: only Explore's facet counts (#1052) answer 503 for `project`, or again normally.
    const { project, down } = await readBody(req);
    if (down) facetsDown.add(String(project));
    else facetsDown.delete(String(project));
    return send(res, 204);
  }
  const sessionPath = path.match(/^\/api\/v1\/users\/me\/sessions(?:\/([^/]+))?$/);
  if (sessionPath) {
    const access = req.headers.authorization?.replace(/^Bearer /, "") ?? "";
    const user = userByAccess.get(access);
    const all = user ? sessionsByUser.get(user) : undefined;
    if (!user || !all) return problem(res, 401, "unauthenticated");
    const sub = sessionPath[1];
    if (req.method === "GET" && sub === undefined) {
      const sessions = all
        .map(({ access: holder, ...rest }) => ({ ...rest, current: holder === access }))
        .sort((a, b) => b.last_seen_at.localeCompare(a.last_seen_at));
      return send(res, 200, { sessions });
    }
    if (req.method === "POST" && sub === "revoke-others") {
      const keep = all.filter((s) => s.access === access);
      sessionsByUser.set(user, keep);
      return send(res, 200, { revoked: all.length - keep.length });
    }
    if (req.method === "DELETE" && sub !== undefined) {
      const gone = all.find((s) => s.id === sub);
      sessionsByUser.set(user, all.filter((s) => s.id !== sub));
      if (gone?.access) userByAccess.delete(gone.access);
      return send(res, 204);
    }
  }
  if (path === "/api/v1/users/me/identities" || path.startsWith("/api/v1/users/me/identities/")) {
    if (!req.headers.authorization?.startsWith("Bearer at_")) return problem(res, 401, "unauthenticated");
    if (req.method === "GET" && path === "/api/v1/users/me/identities") return send(res, 200, { identities });
    if (req.method === "DELETE") {
      const id = decodeURIComponent(path.slice("/api/v1/users/me/identities/".length));
      const before = identities.length;
      identities = identities.filter((i) => i.id !== id);
      return identities.length < before ? send(res, 204) : problem(res, 410, "oauth_identity_gone");
    }
  }
  if (req.method === "POST" && path === "/__fake/invitations") {
    // What someone else does to an invitation while Welcome is open: accepting it elsewhere, or
    // revoking it. Either way the card on the screen is stale.
    const { id, state } = await readBody(req);
    for (const list of myInvitesByUser.values()) {
      const at = list.findIndex((inv) => inv.id === id);
      if (at < 0) continue;
      if (state === "revoked") list.splice(at, 1);
      else list[at].accepted = true;
    }
    return send(res, 200, { ok: true });
  }
  if (req.method === "POST" && path === "/__fake/identities") {
    const body = await readBody(req);
    identities = Array.isArray(body.identities) ? (body.identities as Identity[]) : [];
    return send(res, 200, { identities });
  }
  if (path.startsWith("/api/v1/auth/passkeys/register/") || path.startsWith("/api/v1/users/me/passkeys")) {
    const user = signedInUser(req);
    if (!user) return problem(res, 401, "unauthenticated");
    const list = passkeys.get(user) ?? [];

    if (req.method === "POST" && path === "/api/v1/auth/passkeys/register/options") {
      const id = token();
      const challenge = b64u(randomBytes(32));
      registrations.set(id, { user, challenge });
      return send(res, 200, {
        challenge_id: id,
        options: {
          publicKey: {
            challenge,
            rp: { id: new URL(UI_URL).hostname, name: "APILens" },
            user: { id: b64u(Buffer.from(user)), name: "you@example.com", displayName: "Fake User" },
            pubKeyCredParams: [
              { type: "public-key", alg: -7 },
              { type: "public-key", alg: -257 },
            ],
            timeout: 60_000,
            excludeCredentials: list.map((p) => ({ type: "public-key", id: p.credential_id })),
            authenticatorSelection: { residentKey: "required", requireResidentKey: true, userVerification: "preferred" },
            attestation: "none",
          },
        },
      });
    }
    if (req.method === "POST" && path === "/api/v1/auth/passkeys/register/verify") {
      const { challenge_id: id, response, name } = await readBody(req);
      const reg = typeof id === "string" ? registrations.get(id) : undefined;
      if (typeof id === "string") registrations.delete(id);
      const credential = response as { rawId?: string; response?: { clientDataJSON?: string; transports?: string[] } } | undefined;
      if (!reg || reg.user !== user || !credential?.rawId || !credential.response?.clientDataJSON) {
        return problem(res, 401, "passkey_failed");
      }
      const client = JSON.parse(Buffer.from(credential.response.clientDataJSON, "base64url").toString("utf8"));
      if (client.type !== "webauthn.create" || client.challenge !== reg.challenge || client.origin !== UI_URL) {
        return problem(res, 401, "passkey_failed");
      }
      if ([...passkeys.values()].flat().some((p) => p.credential_id === credential.rawId)) {
        return problem(res, 409, "passkey_already_registered");
      }
      const label = typeof name === "string" ? name.trim() : "";
      if (label.length > 64) return problem(res, 400, "invalid_request");
      const stored: FakePasskey = {
        id: randomUUID(),
        credential_id: credential.rawId,
        // Identity names it after the authenticator, or the browser and OS; the virtual
        // authenticator reports no AAGUID.
        name: label || "Chrome",
        aaguid: ZERO_AAGUID,
        authenticator: "",
        transports: credential.response.transports ?? [],
        backup_eligible: false,
        backup_state: false,
        created_at: new Date().toISOString(),
        last_used_at: null,
      };
      passkeys.set(user, [...list, stored]);
      return send(res, 201, listed(stored));
    }
    if (req.method === "GET" && path === "/api/v1/users/me/passkeys") {
      return send(res, 200, { passkeys: list.map(listed) });
    }
    const one = path.match(/^\/api\/v1\/users\/me\/passkeys\/([^/]+)$/);
    const found = one ? list.find((p) => p.id === decodeURIComponent(one[1])) : undefined;
    if (one && req.method === "PATCH") {
      const { name } = await readBody(req);
      const label = typeof name === "string" ? name.trim() : "";
      if (!label || label.length > 64) return problem(res, 400, "invalid_request");
      if (!found) return problem(res, 410, "passkey_gone");
      found.name = label;
      return send(res, 200, listed(found));
    }
    if (one && req.method === "DELETE") {
      if (!found) return problem(res, 410, "passkey_gone");
      passkeys.set(
        user,
        list.filter((p) => p !== found),
      );
      return send(res, 204);
    }
    return problem(res, 404, "not_found");
  }

  if (req.method === "POST" && (path === "/api/v1/auth/reauth/options" || path === "/api/v1/auth/reauth/verify")) {
    return reauth(req, res, path.slice("/api/v1/auth/reauth/".length));
  }
  if (path.startsWith("/api/v1/auth/2fa/") && path !== "/api/v1/auth/2fa/exchange") {
    const t = totps.get(req.headers.authorization?.replace(/^Bearer /, "") ?? "");
    if (!t) return problem(res, 401, "unauthenticated");
    return twoFactor(req, res, path.slice("/api/v1/auth/2fa".length), t);
  }
  if (req.method === "POST" && path === "/__fake/handoff") {
    const {
      next,
      role,
      totp_secret: secret,
      backup_codes: backups,
      passkeys: seeds,
      capabilities: caps,
      api_keys: keys,
      sso,
      stale,
      joinable,
      extra,
      orgs: seedOrgs,
      invitations: seedInvites,
      no_orgs: noOrgs,
    } = await readBody(req);
    const codes = Array.isArray(backups) ? backups.map(String) : [];
    const seeded: Seeds = {
      passkeys: Array.isArray(seeds) ? (seeds as Record<string, unknown>[]) : [],
      capabilities: Array.isArray(caps) ? caps.map(String) : undefined,
      apiKeys: keys === "measured" ? "measured" : Array.isArray(keys) ? (keys as Record<string, unknown>[]) : [],
      sso: typeof sso === "object" && sso !== null && !Array.isArray(sso) ? (sso as Record<string, unknown>) : undefined,
      joinable: Array.isArray(joinable) ? (joinable as Record<string, unknown>[]) : [],
      extra: typeof extra === "object" && extra !== null && !Array.isArray(extra) ? (extra as Seeds["extra"]) : undefined,
      orgs: Array.isArray(seedOrgs) ? (seedOrgs as { slug: string; name: string }[]) : [],
      invitations: Array.isArray(seedInvites) ? (seedInvites as Record<string, unknown>[]) : [],
      noOrgs: noOrgs === true,
    };
    const r = ROLES.has(role as Role) ? (role as Role) : "owner";
    const code = issueHandoff(String(next ?? "/"), typeof secret === "string" ? secret : undefined, codes, seeded, stale === true, r);
    return send(res, 200, { code });
  }
  if (await repositoryHost(req, res, path, url)) return;
  if (await alerts(req, res, path, url)) return;
  if (await accessAndAudit(req, res, path, url)) return;
  if (await projectSettings(req, res, path)) return;
  return problem(res, 404, "not_found");
}

/** Re-authentication challenges (#803): challenge id → user and challenge (once, like identity). */
const reauthChallenges = new Map<string, { user: string; challenge: string }>();
/** Access tokens whose user asked for an emailed re-authentication code (never sent anywhere). */
const reauthEmailed = new Set<string>();
/** The emailed re-authentication code (the fake sends no mail). */
const REAUTH_EMAIL_CODE = "123456";

const bearerOf = (req: IncomingMessage) => req.headers.authorization?.replace(/^Bearer /, "") ?? "";

/** `POST /auth/reauth/{options|verify}` as in internal/identity/reauth.go. */
async function reauth(req: IncomingMessage, res: ServerResponse, route: string) {
  const access = bearerOf(req);
  const user = userByAccess.get(access);
  const t = totps.get(access);
  if (!user || !t) return problem(res, 401, "unauthenticated");
  const keys = passkeys.get(user) ?? [];
  const methods = [...(keys.length > 0 ? ["passkey"] : []), t.secret ? "totp" : "email"];
  const body = await readBody(req);

  if (route === "options") {
    const sent = body.send_email_code === true && methods.includes("email");
    if (sent) reauthEmailed.add(access);
    let passkey: unknown;
    if (methods.includes("passkey")) {
      const id = token();
      const challenge = b64u(randomBytes(32));
      reauthChallenges.set(id, { user, challenge });
      passkey = {
        challenge_id: id,
        options: {
          publicKey: {
            challenge,
            rpId: "localhost",
            timeout: 60000,
            userVerification: "preferred",
            allowCredentials: keys.map((k) => ({ type: "public-key", id: k.credential_id })),
          },
        },
      };
    }
    return send(res, 200, { methods, ...(passkey ? { passkey } : {}), email_code_sent: sent });
  }
  if (route !== "verify") return problem(res, 404, "not_found");
  const method = String(body.method ?? "");
  if (!methods.includes(method)) return problem(res, 400, "invalid_request");
  const code = typeof body.code === "string" ? body.code.replace(/[\s-]/g, "") : "";
  if (method === "totp" && !totpValid(t.secret as Buffer, code)) return problem(res, 400, "invalid_code");
  if (method === "email" && (!reauthEmailed.has(access) || code !== REAUTH_EMAIL_CODE)) return problem(res, 400, "invalid_code");
  if (method === "passkey") {
    const ch = reauthChallenges.get(String(body.challenge_id ?? ""));
    reauthChallenges.delete(String(body.challenge_id ?? ""));
    const credential = body.response as { rawId?: string; response?: { clientDataJSON?: string } } | undefined;
    if (!ch || ch.user !== user || !credential?.rawId || !credential.response?.clientDataJSON) return problem(res, 401, "passkey_failed");
    const client = JSON.parse(Buffer.from(credential.response.clientDataJSON, "base64url").toString("utf8"));
    if (client.type !== "webauthn.get" || client.challenge !== ch.challenge || client.origin !== UI_URL) return problem(res, 401, "passkey_failed");
    if (!keys.some((k) => k.credential_id === credential.rawId)) return problem(res, 401, "passkey_unknown");
  }
  // Same session, new access token whose auth_time is now; the refresh token does not change.
  reauthEmailed.delete(access);
  t.stale = false;
  const fresh = `at_${token()}`;
  userByAccess.set(fresh, user);
  totps.set(fresh, t);
  const mine = sessionsByUser.get(user)?.find((s) => s.access === access);
  if (mine) mine.access = fresh;
  return send(res, 200, { access_token: fresh, expires_in: 900, auth_time: new Date().toISOString() });
}

/** The two-factor settings endpoints, with identity's answers and status codes. */
async function twoFactor(req: IncomingMessage, res: ServerResponse, route: string, t: Totp) {
  const status = () => ({
    enabled: t.secret !== null,
    confirmed_at: t.confirmedAt,
    backup_codes_remaining: t.secret ? t.backupCodes.size : 0,
  });
  const totpCode = (v: unknown) => (typeof v === "string" && /^[0-9]{6}$/.test(v) ? v : null);

  if (req.method === "GET" && route === "/status") return send(res, 200, status());
  if (req.method !== "POST") return problem(res, 404, "not_found");
  const body = await readBody(req);

  if (route === "/enable") {
    if (t.stale) return problem(res, 403, "reauth_required");
    if (t.secret) return problem(res, 409, "already_enabled");
    t.pending = randomBytes(20);
    const secret = base32Encode(t.pending);
    const uri = `otpauth://totp/APILens:you%40example.com?secret=${secret}&issuer=APILens&algorithm=SHA1&digits=6&period=30`;
    return send(res, 200, { secret, otpauth_uri: uri });
  }
  if (route === "/verify") {
    const code = totpCode(body.code);
    if (!code) return problem(res, 422, "validation_failed");
    if (t.secret) return problem(res, 409, "already_enabled");
    if (!t.pending) return problem(res, 400, "invalid_request");
    if (!totpValid(t.pending, code)) return problem(res, 401, "invalid_totp");
    const codes = newBackupCodes();
    t.secret = t.pending;
    t.pending = null;
    t.confirmedAt = new Date().toISOString();
    t.backupCodes = new Set(codes.map(normalizeBackup));
    return send(res, 200, { backup_codes: codes });
  }
  if (route === "/disable") {
    const code = typeof body.code === "string" ? body.code : null;
    const backup = typeof body.backup_code === "string" ? body.backup_code : null;
    if ((code === null) === (backup === null)) return problem(res, 400, "invalid_request");
    if (!t.secret) return problem(res, 409, "not_enabled");
    const ok = code !== null ? totpValid(t.secret, code) : t.backupCodes.delete(normalizeBackup(backup as string));
    if (!ok) return problem(res, 401, "invalid_totp");
    t.secret = null;
    t.confirmedAt = null;
    t.backupCodes = new Set();
    return send(res, 204);
  }
  if (route === "/backup-codes/regenerate") {
    const code = totpCode(body.code);
    if (!code) return problem(res, 422, "validation_failed");
    if (!t.secret) return problem(res, 409, "not_enabled");
    if (!totpValid(t.secret, code)) return problem(res, 401, "invalid_totp");
    const codes = newBackupCodes();
    t.backupCodes = new Set(codes.map(normalizeBackup));
    return send(res, 200, { backup_codes: codes });
  }
  return problem(res, 404, "not_found");
}

/** The acme organization's member endpoints, with the API's rules (internal/controlplane/orgs/members.go). */
async function orgs(req: IncomingMessage, res: ServerResponse, slug: string, what: string, sub: string | undefined, resend = false) {
  const user = userByAccess.get(req.headers.authorization?.replace(/^Bearer /, "") ?? "");
  const members = user ? membersByUser.get(user) : undefined;
  if (!user || !members) return problem(res, 401, "unauthenticated");
  if (slug !== "acme") {
    // Onboarding's 'Invite your team' (#336) invites to the organization the user just created.
    if (createdOrgs.get(slug)?.owner === user && what === "invitations" && sub === undefined && req.method === "POST") {
      return inviteToCreatedOrg(req, res, user, slug, members.filter((m) => m.user.id === user));
    }
    return problem(res, 404, "not_found");
  }
  const me = roleOf(user);
  const manage = me === "owner" || me === "admin";
  const owners = members.filter((m) => m.role === "owner").length;
  const target = sub ? members.find((m) => m.user.id === sub) : undefined;

  if (what === "members" && sub === undefined && req.method === "GET") return send(res, 200, members);
  if (what === "members" && sub !== undefined && (req.method === "PATCH" || req.method === "DELETE")) {
    const role = req.method === "PATCH" ? ((await readBody(req)).role as Role) : undefined;
    if (req.method === "PATCH" && !ROLES.has(role as Role)) return problem(res, 400, "invalid_request");
    if (!manage) return problem(res, 403, "forbidden");
    if (!target) return problem(res, 410, "member_gone");
    if ((target.role === "owner" || role === "owner") && me !== "owner") return problem(res, 403, "forbidden");
    if (target.role === "owner" && role !== "owner" && owners <= 1) return problem(res, 409, "last_owner");
    if (role === undefined) {
      membersByUser.set(user, members.filter((m) => m !== target));
      return send(res, 204);
    }
    target.role = role;
    return send(res, 200, target);
  }
  if (what === "transfer-ownership" && sub === undefined && req.method === "POST") {
    const { user_id: to } = await readBody(req);
    if (me !== "owner") return problem(res, 403, "forbidden");
    if (to === user) return problem(res, 400, "invalid_request");
    const next = members.find((m) => m.user.id === to);
    if (!next) return problem(res, 410, "member_gone");
    next.role = "owner";
    const self = members.find((m) => m.user.id === user);
    if (self) self.role = "admin";
    return send(res, 204);
  }
  const invitations = invitationsByUser.get(user) ?? [];
  if (what === "invitations" && sub === undefined && req.method === "GET") {
    if (!manage) return problem(res, 403, "forbidden");
    return send(res, 200, [...invitations].sort((a, b) => b.created_at.localeCompare(a.created_at)));
  }
  if (what === "invitations" && sub === undefined && req.method === "POST") {
    const { invites, project_grants: grants } = await readBody(req);
    if (!manage) return problem(res, 403, "forbidden");
    if (!Array.isArray(invites) || invites.length === 0 || invites.length > 50) return problem(res, 400, "invalid_request");
    const self = members.find((m) => m.user.id === user);
    if (Array.isArray(grants) && grants.length > 0) return inviteWithGrants(res, user, invites, grants, members, self);
    const seen = new Set<string>();
    const results = invites.map((i: { email?: unknown; role?: unknown }) => {
      const email = String(i.email ?? "").toLowerCase();
      const role = String(i.role ?? "member") as FakeInvitation["role"];
      if (seen.has(email)) return { email, status: "duplicate" };
      seen.add(email);
      if (members.some((m) => m.user.email === email)) return { email, status: "already_member" };
      const list = invitationsByUser.get(user) ?? [];
      const replaced = list.some((v) => v.email === email);
      const now = Date.now();
      const invitation: FakeInvitation = {
        id: randomUUID(),
        email,
        role,
        created_at: new Date(now).toISOString(),
        expires_at: new Date(now + INVITE_TTL_MS).toISOString(),
        resent_at: null,
        invited_by: self ? { id: self.user.id, email: self.user.email, name: self.user.name } : undefined,
      };
      invitationsByUser.set(user, [...list.filter((v) => v.email !== email), invitation]);
      return { email, status: replaced ? "replaced" : "invited", invitation };
    });
    return send(res, 200, { results });
  }
  if (what === "invitations" && sub !== undefined && ((resend && req.method === "POST") || (!resend && req.method === "DELETE"))) {
    if (!manage) return problem(res, 403, "forbidden");
    const inv = (invitations.find((v) => v.id === sub) ?? (accessState.invitations.find((v) => v.id === sub) as FakeInvitation | undefined));
    if (!inv) return problem(res, 410, "invite_expired");
    if (!resend) {
      invitationsByUser.set(user, invitations.filter((v) => v !== inv));
      accessState.invitations = accessState.invitations.filter((v) => v !== (inv as unknown));
      return send(res, 204);
    }
    const wait = Date.parse(inv.resent_at ?? inv.created_at) + RESEND_COOLDOWN_MS - Date.now();
    if (wait > 0) {
      const retry = Math.max(1, Math.ceil(wait / 1000));
      res.writeHead(429, { "content-type": "application/problem+json", "retry-after": String(retry), "cache-control": "no-store" });
      return res.end(JSON.stringify({ status: 429, title: "rate_limited", code: "rate_limited", retry_after: retry }));
    }
    const now = Date.now();
    inv.resent_at = new Date(now).toISOString();
    inv.expires_at = new Date(now + INVITE_TTL_MS).toISOString();
    return send(res, 200, inv);
  }
  return problem(res, 404, "not_found");
}

/**
 * `POST /orgs/acme/invitations` with `project_grants` (#809): every grant must name shop and the
 * caller needs access.manage on it (403 forbidden, nothing created). The invitations land in
 * shop's pending invitations (`GET /projects/shop/invitations`), carrying the role.
 */
function inviteWithGrants(res: ServerResponse, user: string, invites: { email?: unknown; role?: unknown }[], grants: { project?: unknown; role?: unknown }[], members: { user: { email: string } }[], self: { user: { id: string; email: string; name: string } } | undefined) {
  if (grants.length > 20 || !grants.every((g) => g.project === PROJECT && typeof g.role === "string" && g.role in PROJECT_RANK)) return problem(res, 400, "invalid_request");
  if (!capabilitiesOf(user).includes("access.manage")) return problem(res, 403, "forbidden");
  const project_grants = grants.map((g) => ({ project_id: "c3d4e5f6-a7b8-4c9d-8e0f-1a2b3c4d5e6f", project: PROJECT, project_name: shopContextName(), role: g.role }));
  const seen = new Set<string>();
  const results = invites.map((i) => {
    const email = String(i.email ?? "").toLowerCase();
    if (seen.has(email)) return { email, status: "duplicate" };
    seen.add(email);
    if (members.some((m) => m.user.email === email)) return { email, status: "already_member" };
    const replaced = accessState.invitations.some((v) => v.email === email);
    const now = Date.now();
    const invitation = {
      id: randomUUID(),
      email,
      role: String(i.role ?? "member"),
      project_grants,
      created_at: new Date(now).toISOString(),
      expires_at: new Date(now + INVITE_TTL_MS).toISOString(),
      resent_at: null,
      ...(self ? { invited_by: { id: self.user.id, email: self.user.email, name: self.user.name } } : {}),
    };
    accessState.invitations = [...accessState.invitations.filter((v) => v.email !== email), invitation];
    return { email, status: replaced ? "replaced" : "invited", invitation };
  });
  return send(res, 200, { results });
}

/** Invitations to the organizations users created in onboarding (#336), by org slug. */
const createdOrgInvitations = new Map<string, Set<string>>();

/**
 * `POST /orgs/{slug}/invitations` on an organization the user created (#336), with the API's
 * per-address results: the creator is its only member. Inviting `down@example.com` answers 503
 * unavailable, for the error path.
 */
async function inviteToCreatedOrg(req: IncomingMessage, res: ServerResponse, user: string, slug: string, members: FakeMember[]) {
  const { invites } = await readBody(req);
  if (!Array.isArray(invites) || invites.length === 0 || invites.length > 50) return problem(res, 400, "invalid_request");
  const emails = invites.map((i: { email?: unknown }) => String(i.email ?? "").toLowerCase());
  if (emails.includes("down@example.com")) return problem(res, 503, "unavailable");
  const pending = createdOrgInvitations.get(slug) ?? new Set<string>();
  createdOrgInvitations.set(slug, pending);
  const seen = new Set<string>();
  const now = Date.now();
  const self = members[0];
  const results = invites.map((i: { email?: unknown; role?: unknown }) => {
    const email = String(i.email ?? "").toLowerCase();
    if (seen.has(email)) return { email, status: "duplicate" };
    seen.add(email);
    if (members.some((m) => m.user.email === email)) return { email, status: "already_member" };
    const replaced = pending.has(email);
    pending.add(email);
    const invitation: FakeInvitation = {
      id: randomUUID(),
      email,
      role: String(i.role ?? "member") as FakeInvitation["role"],
      created_at: new Date(now).toISOString(),
      expires_at: new Date(now + INVITE_TTL_MS).toISOString(),
      resent_at: null,
      invited_by: self ? { id: user, email: self.user.email, name: self.user.name } : undefined,
    };
    return { email, status: replaced ? "replaced" : "invited", invitation };
  });
  return send(res, 200, { results });
}

/** acme's SSO connection endpoints, with the API's rules (internal/controlplane/orgs/sso_connection.go). */
async function orgSSO(req: IncomingMessage, res: ServerResponse, slug: string, test: boolean) {
  const user = signedInUser(req);
  if (!user || !membersByUser.has(user)) return problem(res, 401, "unauthenticated");
  if (slug !== "acme") return problem(res, 404, "not_found");
  if (roleOf(user) !== "owner") return problem(res, 403, "forbidden");
  const cur = ssoByUser.get(user);

  if (test && req.method === "POST") {
    const body = await readBody(req);
    const issuer = typeof body.issuer === "string" && body.issuer ? body.issuer : (cur?.issuer as string | undefined);
    if (!issuer) return problem(res, 409, "sso_not_configured");
    if (issuer.includes("broken")) return send(res, 200, { ok: false, issuer, error: "unreachable" });
    const base = issuer.replace(/\/+$/, "");
    return send(res, 200, {
      ok: true,
      issuer,
      authorization_endpoint: `${base}/authorize`,
      token_endpoint: `${base}/token`,
      userinfo_endpoint: `${base}/userinfo`,
      jwks_uri: `${base}/jwks`,
      scopes_supported: ["openid", "email", "profile"],
      response_types_supported: ["code"],
      id_token_signing_alg_values_supported: ["RS256"],
    });
  }
  if (test) return problem(res, 404, "not_found");
  if (req.method === "GET") return cur ? send(res, 200, cur) : problem(res, 409, "sso_not_configured");
  if (req.method === "DELETE") {
    if (!cur) return problem(res, 409, "sso_not_configured");
    ssoByUser.delete(user);
    return send(res, 204);
  }
  if (req.method === "PUT") {
    const body = await readBody(req);
    const secret = typeof body.client_secret === "string" && body.client_secret !== "********" ? body.client_secret : "";
    const domains = Array.isArray(body.domains) ? body.domains.map(String) : [];
    if (typeof body.issuer !== "string" || !body.issuer || typeof body.client_id !== "string" || !body.client_id || domains.length === 0) {
      return problem(res, 400, "invalid_request");
    }
    if (!cur && !secret) return problem(res, 400, "invalid_request");
    if (domains.some((d: string) => d === "gmail.com" || d === "outlook.com")) return problem(res, 422, "domain_not_allowed");
    if (body.enforce === true && !(cur?.enforce === true) && !cur?.last_login_at) return problem(res, 409, "sso_untested");
    const next = ssoConnection({
      ...(cur ?? {}),
      issuer: body.issuer,
      client_id: body.client_id,
      domains,
      enforce: body.enforce === true,
      default_role: typeof body.default_role === "string" ? body.default_role : "member",
      updated_at: new Date().toISOString(),
    });
    ssoByUser.set(user, next);
    return send(res, 200, next);
  }
  return problem(res, 404, "not_found");
}

/** Whether APILens's own ingest is degraded for shop (the Incidents list says so); `/__fake/alerts` {ingest_degraded}, reset by {reset}. */
let ingestDegraded = false;

/** Whether shop's Error burn Detector is on (the default); reset by `/__fake/alerts` {reset}. */
let detectorEnabled = true;
let detectorLearning = false;
/** The Tuning of the Detectors (ticket 19): Sensitivity, per-app overrides, Exclusions and Mutes. */
let detectorSensitivity = "medium";
let detectorOverrides: { app_id: string; app: string; enabled: boolean | null; sensitivity: string | null }[] = [];
let detectorExclusions: { id: string; detector: string; kind: string; app_id: string | null; app: string | null; value: string; created_at: string }[] = [];
let detectorMutes: { id: string; detector: string | null; rule_id: string | null; app_id: string | null; app: string | null; endpoint: string | null; starts_at: string; ends_at: string; active: boolean }[] = [];
const DETECTOR_APP = { id: "0190a1b2-0000-7000-8000-00000000a001", name: "Storefront" };
let detectorSeq = 0;

/** Shop's alert rules, channels and events (#610), as the alerts API (#609) keeps them. */
type FakeRule = Record<string, unknown> & { id: string; name: string; app_id: string; metric: string; condition: string; threshold: number; enabled: boolean };
type FakeChannel = { id: string; type: string; name: string; config: Record<string, unknown>; created_by: null; created_at: string; updated_at: string };
type FakeEvent = {
  id: string;
  ref: number;
  rule_id: string;
  state: "triggered" | "resolved";
  value: number;
  started_at: string;
  ended_at: string | null;
  notified_at: string | null;
  /** The Impact `/__fake/alerts {impact}` seeded, as the API reads it from raw requests. */
  impact?: { consumers: unknown[]; anonymous: unknown; endpoints: unknown[]; peak_failing_share: number };
  /** The Breakdowns `/__fake/alerts {breakdowns}` seeded, as the refresh job caches them (ticket 21). */
  breakdowns?: { dimensions: { dimension: string; values: Record<string, unknown>[] }[] };
  /** The Evidence `/__fake/alerts {evidence}` seeded, as the capture job stores it (ticket 22). */
  evidence?: Record<string, unknown>;
  /** The Incident links `/__fake/alerts {linked}` seeded, in both directions (incidents v2, ADR 0020). */
  linked?: Record<string, unknown>[];
  /** What people did to the Incident (ticket 09); the Alert's own state is never touched. */
  /** The Cause `/__fake/alerts {cause: rule}` seeded and what people chose (ticket 15): the 412 response Issue at 70% and the KeyError exception Issue at 30%. */
  cause?: { issue: string; edited: boolean };
  response?: { state?: "open" | "acknowledged" | "resolved"; resolved_at?: string | null; title?: string; severity?: string; assignee?: { user_id: string; name: string } | null; entries: Record<string, unknown>[] };
};
const SEVERITY_RANK = ["critical", "high", "medium", "low"];
/** The Issues an Incident's Cause can be: id, how the Issue reads, and the share of the failures it is behind when seeded. */
const CAUSE_ISSUES = [
  { id: "0a1b2c3d-0000-4000-8000-000000000003", fingerprint: "aaaaaaaaaaaaaaaa", title: "412 Insufficient disk space", source: "response", status_code: 412, share: 0.7 },
  { id: "0a1b2c3d-0000-4000-8000-000000000001", fingerprint: "9f86d081884c7d65", title: "KeyError: order not found", source: "exception", status_code: null, share: 0.3 },
];
const causeIssue = (c: (typeof CAUSE_ISSUES)[number], share: number | null) => ({
  id: c.id, app_id: "11111111-1111-4111-8111-111111111111", fingerprint: c.fingerprint, title: c.title, source: c.source, status_code: c.status_code, share,
});
/** The project's members the assignee picker lists. */
const INCIDENT_MEMBERS = [
  { user_id: "00000000-0000-4000-8000-0000000000a1", name: "Ada Admin" },
  { user_id: "00000000-0000-4000-8000-0000000000b2", name: "Grace Hopper" },
];
let alertRules: FakeRule[] = [];
let alertChannels: FakeChannel[] = [];
let alertEvents: FakeEvent[] = [];
/** The last Incident number handed out: every alert opens its own Incident (INC-1, INC-2, ...). */
let incidentRef = 0;

const ALERT_RATE_METRICS = new Set(["error_rate", "server_error_rate", "client_error_rate", "cpu_throttled_ratio", "ai_error_rate"]);
const ALERT_METRICS = new Set([
  "traffic",
  "errors",
  "error_rate",
  "server_errors",
  "server_error_rate",
  "client_errors",
  "client_error_rate",
  "p50",
  "p75",
  "p95",
  "apdex",
  "unique_consumers",
  "cpu_pct_of_limit",
  "memory_pct_of_limit",
  "cpu_throttled_ratio",
  "event_loop_p99_ms",
  "gc_pause_pct",
  "oom_kills",
  "restarts",
  "ai_spend_usd",
  "ai_calls_per_request",
  "ai_error_rate",
  "ai_ttft_p95",
]);
const ALERT_CONDITIONS = new Set(["gt", "gte", "lt", "lte"]);

function eventOut(e: FakeEvent) {
  const r = alertRules.find((x) => x.id === e.rule_id);
  return { ...e, rule_name: r?.name ?? "", app_id: r?.app_id ?? "", environment: r?.environment ?? "", metric: r?.metric ?? "" };
}

/** An Alert as an Incident's summary: its Incident, one per Alert. */
function incidentOut(e: FakeEvent) {
  const r = alertRules.find((x) => x.id === e.rule_id);
  const app = shopApps.find((a) => a.id === r?.app_id);
  const env = String(r?.environment ?? "");
  const state = e.response?.state ?? (e.state === "triggered" ? "open" : "resolved");
  return {
    id: e.id,
    ref: e.ref,
    reference: `INC-${e.ref}`,
    title: e.response?.title ?? `${r?.name ?? ""} on ${app?.name ?? ""} · ${env}`,
    state,
    severity: e.response?.severity ?? "medium",
    environment: env,
    apps: app ? [{ id: app.id, name: app.name }] : [],
    started_at: e.started_at,
    resolved_at: state === "resolved" ? (e.response?.resolved_at ?? e.ended_at) : null,
    impact: e.impact ? { affected_consumers: e.impact.consumers.length, anonymous_share: (e.impact.anonymous as { share: number }).share, endpoint_count: e.impact.endpoints.length, peak_failing_share: e.impact.peak_failing_share } : null,
  };
}

/** The Incidents an Issue caused (role cause) or contributed to (related), as Issue detail lists them. */
function issueIncidents(issue: string) {
  return alertEvents
    .filter((e) => e.cause && CAUSE_ISSUES.some((c) => c.id === issue))
    .map((e) => ({ ...incidentOut(e), role: e.cause!.issue === issue ? "cause" : "related" }))
    .map(({ id, ref, reference, title, state, severity, started_at, role }) => ({ id, ref, reference, title, state, severity, started_at, role }));
}

function incidentDetailOut(e: FakeEvent) {
  const r = alertRules.find((x) => x.id === e.rule_id);
  const source = { kind: "rule", id: e.rule_id, name: r?.name ?? "" };
  const entry = (id: number, at: string, kind: string, actor: { kind: string; label: string }, payload: Record<string, unknown> = {}) => ({
    id: e.ref * 10 + id,
    at,
    kind,
    actor: { ...actor, user_id: null },
    payload,
  });
  const rule = { kind: "rule", label: source.name };
  return {
    ...incidentOut(e),
    assignee: e.response?.assignee ?? null,
    cause: e.cause ? { ...causeIssue(CAUSE_ISSUES.find((c) => c.id === e.cause!.issue)!, e.cause.edited ? null : CAUSE_ISSUES.find((c) => c.id === e.cause!.issue)!.share), edited: e.cause.edited } : null,
    related_issues: e.cause ? CAUSE_ISSUES.filter((c) => c.id !== e.cause!.issue).map((c) => causeIssue(c, c.share)) : [],
    links: externalLinks.get(`incident:${e.ref}`) ?? [],
    linked_incidents: e.linked ?? [],
    alerts: [
      { id: e.id, source, scope: { app_id: r?.app_id ?? null, environment: String(r?.environment ?? "") }, state: e.state, value: e.value, started_at: e.started_at, ended_at: e.ended_at },
    ],
    timeline: [
      entry(1, e.started_at, "opened", rule),
      entry(2, e.started_at, "alert_joined", rule, { alert_id: e.id, source }),
      ...(e.ended_at ? [entry(3, e.ended_at, "alert_resolved", rule, { alert_id: e.id, source }), entry(4, e.ended_at, "resolved", { kind: "system", label: "" })] : []),
      ...(e.response?.entries ?? []),
    ],
  };
}

function ruleOut(r: FakeRule) {
  const open = alertEvents.find((e) => e.rule_id === r.id && e.state === "triggered");
  const latest = alertEvents.find((e) => e.rule_id === r.id);
  const state = latest
    ? { status: open ? "triggered" : "ok", since: open?.started_at ?? latest.ended_at, evaluated_at: new Date().toISOString(), value: latest.value, breached: Boolean(open) }
    : undefined;
  return { ...r, ...(state ? { state } : {}) };
}

/** The rule body as the API checks it, or the problem code. */
function checkRule(b: Record<string, unknown>, create: boolean): { ok: true; rule: Record<string, unknown> } | { ok: false; status: number; code: string } {
  const name = String(b.name ?? "").trim();
  const env = String(b.environment ?? "").trim();
  const threshold = Number(b.threshold);
  const every = b.every_s === undefined || b.every_s === null ? null : Number(b.every_s);
  const cron = typeof b.cron === "string" && b.cron ? b.cron : null;
  if (!name || name.length > 128 || !env || !ALERT_METRICS.has(String(b.metric)) || !ALERT_CONDITIONS.has(String(b.condition))) return { ok: false, status: 422, code: "validation_failed" };
  if (!Number.isFinite(threshold) || threshold < 0 || ((ALERT_RATE_METRICS.has(String(b.metric)) || b.metric === "apdex") && threshold > 1)) return { ok: false, status: 422, code: "validation_failed" };
  if ((every === null) === (cron === null)) return { ok: false, status: 422, code: "validation_failed" };
  if (create && !shopApps.some((a) => a.id === b.app_id)) return { ok: false, status: 422, code: "validation_failed" };
  const channels = Array.isArray(b.channel_ids) ? b.channel_ids.map(String) : [];
  if (channels.some((c) => !alertChannels.some((x) => x.id === c))) return { ok: false, status: 422, code: "validation_failed" };
  return {
    ok: true,
    rule: {
      environment: env,
      name,
      description: String(b.description ?? ""),
      metric: b.metric,
      condition: b.condition,
      threshold,
      window_s: Number(b.window_s ?? 300),
      every_s: every,
      cron,
      notify_after_s: Number(b.notify_after_s ?? 0),
      resolve_after_s: Number(b.resolve_after_s ?? 0),
      filters: (b.filters as Record<string, unknown>) ?? {},
      channel_ids: channels,
      enabled: b.enabled !== false,
    },
  };
}

/** One respond action on an Incident (ticket 09), as the API applies it; "conflict" or "invalid" when it refuses. */
function respondToFakeIncident(e: FakeEvent, action: string, user: string, body: Record<string, unknown>): "ok" | "conflict" | "invalid" {
  const response = (e.response ??= { entries: [] });
  const state = incidentOut(e).state;
  const at = new Date().toISOString();
  const add = (kind: string, payload: Record<string, unknown> = {}) =>
    response.entries.push({ id: e.ref * 10 + 10 + response.entries.length, at, kind, actor: { kind: "user", user_id: user, label: "Fake User" }, payload });
  if (action === "acknowledge") {
    if (state !== "open") return "conflict";
    response.state = "acknowledged";
    add("acknowledged");
  } else if (action === "resolve") {
    if (state === "resolved") return "conflict";
    response.state = "resolved";
    response.resolved_at = at;
    add("resolved", { firing_alerts: e.state === "triggered" ? [{ alert_id: e.id, name: alertRules.find((r) => r.id === e.rule_id)?.name ?? "" }] : [] });
  } else if (action === "reopen") {
    if (state !== "resolved") return "conflict";
    response.state = "open";
    add("reopened");
  } else if (action === "assignee") {
    const member = body.user_id === null ? null : INCIDENT_MEMBERS.find((m) => m.user_id === body.user_id);
    if (member === undefined) return "invalid";
    response.assignee = member;
    add("assigned", { assignee: member ? { user_id: member.user_id, label: member.name } : null });
  } else if (action === "severity") {
    const to = String(body.severity ?? "");
    if (!["critical", "high", "medium", "low"].includes(to)) return "invalid";
    add("severity_changed", { from: response.severity ?? "medium", to, by: "user" });
    response.severity = to;
  } else if (action === "cause") {
    const chosen = CAUSE_ISSUES.find((c) => c.id === body.issue_id);
    if (!chosen || !e.cause) return "invalid";
    add("cause_changed", { fingerprint: chosen.fingerprint, title: chosen.title, previous_fingerprint: CAUSE_ISSUES.find((c) => c.id === e.cause!.issue)?.fingerprint ?? null });
    e.cause = { issue: chosen.id, edited: true };
  } else if (action === "comments") {
    const text = String(body.body ?? "").trim();
    if (!text) return "invalid";
    add("commented", { body: text });
  } else {
    const title = String(body.title ?? "").trim();
    if (!title) return "invalid";
    response.title = title;
    add("title_edited", { title });
  }
  return "ok";
}

/** The alerts API (#609) for shop, plus the `/__fake/alerts` hook. True when it answered. */
async function alerts(req: IncomingMessage, res: ServerResponse, path: string, url: URL): Promise<boolean> {
  if (req.method === "POST" && path === "/__fake/alerts") {
    const b = await readBody(req);
    if (b.reset) {
      alertRules = [];
      alertChannels = [];
      alertEvents = [];
      incidentRef = 0;
      detectorEnabled = true;
      detectorLearning = false;
      ingestDegraded = false;
      detectorSensitivity = "medium";
      detectorOverrides = [];
      detectorExclusions = [];
      detectorMutes = [];
      externalLinks.clear();
    }
    if (typeof b.ingest_degraded === "boolean") ingestDegraded = b.ingest_degraded;
    if (b.detector_learning === true) detectorLearning = true;
    const seedRule = b.rule as { name?: string; metric?: string; environment?: string; app_id?: string } | undefined;
    if (seedRule) {
      const now = new Date().toISOString();
      alertRules.push({
        id: randomUUID(), name: String(seedRule.name), app_id: seedRule.app_id ?? shopApps[0].id, environment: seedRule.environment ?? "production", metric: seedRule.metric ?? "errors",
        condition: "gt", threshold: 1, window_s: 300, every_s: 60, cron: null, notify_after_s: 0, resolve_after_s: 0, filters: {}, channel_ids: [], enabled: true, description: "", created_by: null, created_at: now, updated_at: now,
      } as FakeRule);
    }
    const trigger = b.trigger as { rule?: string; value?: number; minutes_ago?: number; severity?: string } | undefined;
    if (trigger) {
      const r = alertRules.find((x) => x.name === trigger.rule);
      if (!r) return problem(res, 404, "not_found"), true;
      const at = new Date(Date.now() - (trigger.minutes_ago ?? 0) * 60_000).toISOString();
      // A rule with no channel notifies nobody (#978).
      alertEvents.unshift({ id: randomUUID(), ref: ++incidentRef, rule_id: r.id, state: "triggered", value: Number(trigger.value ?? 0), started_at: at, ended_at: null, notified_at: ((r.channel_ids as string[]) ?? []).length ? at : null, ...(trigger.severity ? { response: { severity: trigger.severity, entries: [] } } : {}) });
    }
    const seededImpact = b.impact as { rule?: string; value?: FakeEvent["impact"] } | undefined;
    if (seededImpact) {
      const r = alertRules.find((x) => x.name === seededImpact.rule);
      const latest = alertEvents.find((e) => e.rule_id === r?.id);
      if (!latest) return problem(res, 404, "not_found"), true;
      latest.impact = seededImpact.value;
    }
    if (typeof b.cause === "string") {
      const r = alertRules.find((x) => x.name === b.cause);
      const latest = alertEvents.find((e) => e.rule_id === r?.id);
      if (!latest) return problem(res, 404, "not_found"), true;
      latest.cause = { issue: CAUSE_ISSUES[0].id, edited: false };
    }
    const seededBreakdowns = b.breakdowns as { rule?: string; value?: FakeEvent["breakdowns"] } | undefined;
    if (seededBreakdowns) {
      const r = alertRules.find((x) => x.name === seededBreakdowns.rule);
      const latest = alertEvents.find((e) => e.rule_id === r?.id);
      if (!latest) return problem(res, 404, "not_found"), true;
      latest.breakdowns = seededBreakdowns.value;
    }
    const seededEvidence = b.evidence as { rule?: string; value?: FakeEvent["evidence"] } | undefined;
    if (seededEvidence) {
      const r = alertRules.find((x) => x.name === seededEvidence.rule);
      const latest = alertEvents.find((e) => e.rule_id === r?.id);
      if (!latest) return problem(res, 404, "not_found"), true;
      latest.evidence = seededEvidence.value;
    }
    const seededLinks = b.linked as { rule?: string; value?: FakeEvent["linked"] } | undefined;
    if (seededLinks) {
      const r = alertRules.find((x) => x.name === seededLinks.rule);
      const latest = alertEvents.find((e) => e.rule_id === r?.id);
      if (!latest) return problem(res, 404, "not_found"), true;
      latest.linked = seededLinks.value;
    }
    if (typeof b.resolve === "string") {
      const r = alertRules.find((x) => x.name === b.resolve);
      const open = alertEvents.find((e) => e.rule_id === r?.id && e.state === "triggered");
      if (!open) return problem(res, 404, "not_found"), true;
      open.state = "resolved";
      open.ended_at = new Date().toISOString();
    }
    return send(res, 204), true;
  }

  const exclusionDelete = path.match(/^\/api\/v1\/projects\/([^/]+)\/detectors\/exclusions\/([0-9a-f-]{36})$/);
  if (exclusionDelete && req.method === "DELETE") {
    const user = signedInUser(req);
    if (!user) return problem(res, 401, "unauthenticated"), true;
    if (!capabilitiesOf(user).includes("alerts.manage")) return problem(res, 403, "forbidden"), true;
    detectorExclusions = detectorExclusions.filter((x) => x.id !== exclusionDelete[2]);
    return send(res, 204), true;
  }
  const det = path.match(/^\/api\/v1\/projects\/([^/]+)\/(detectors|mutes)(?:\/(error_burn|client_error_burst|latency_regression|new_issue|issue_escalation|traffic_drop|exclusions|[0-9a-f-]{36}))?(?:\/(apps|exclusions)(?:\/([0-9a-f-]{36}))?)?$/);
  if (det) {
    const user = signedInUser(req);
    if (!user) return problem(res, 401, "unauthenticated"), true;
    if (decodeURIComponent(det[1]) !== PROJECT) return problem(res, 404, "not_found"), true;
    const kind = det[2];
    const target = det[3];
    const sub = det[4];
    const subId = det[5];
    const out = () => ({
      key: "error_burn",
      name: "Error burn",
      description: "Server failures (5xx) burning through a 99.5% success target, per app, environment and endpoint.",
      enabled: detectorEnabled,
      sensitivity: "medium",
      has_sensitivity: false,
      apps: [],
    });
    const burst = () => ({
      key: "client_error_burst",
      name: "Client error burst",
      description: "A burst of client errors (4xx) well above an endpoint's normal rate, once its app has 24 hours of traffic to learn that rate from.",
      enabled: true,
      sensitivity: detectorSensitivity,
      has_sensitivity: true,
      apps: detectorOverrides,
    });
    const others = [
      { key: "latency_regression", name: "Latency regression", description: "An endpoint's p95 latency well above its learned Baseline for three evaluations in a row." },
      { key: "new_issue", name: "New issue", description: "An error group seen for the first time in an app and environment." },
      { key: "issue_escalation", name: "Issue escalation", description: "An existing error group whose volume has jumped well above its usual rate." },
      { key: "traffic_drop", name: "Traffic drop", description: "An endpoint or app whose requests fall far below its learned Baseline." },
    ].map((x) => ({ ...x, enabled: true, sensitivity: "medium", has_sensitivity: x.key === "latency_regression" || x.key === "traffic_drop", apps: [] }));
    const learning = detectorLearning ? [{ app: "Storefront", environment: "production", until: "2026-12-05T10:00:00Z" }] : [];
    const manage = capabilitiesOf(user).includes("alerts.manage");
    if (kind === "detectors" && req.method === "GET" && !target) {
      return send(res, 200, { detectors: [out(), burst(), ...others], learning, apps: [DETECTOR_APP], exclusions: detectorExclusions, mutes: detectorMutes }), true;
    }
    if (req.method !== "GET" && !manage) return problem(res, 403, "forbidden"), true;
    if (kind === "mutes") {
      if (req.method === "POST" && !target) {
        const b = await readBody(req);
        if ((b.detector === undefined) === (b.rule_id === undefined)) return problem(res, 422, "invalid_request"), true;
        const starts = typeof b.starts_at === "string" ? b.starts_at : new Date().toISOString();
        const ends = typeof b.ends_at === "string" ? b.ends_at : new Date(Date.parse(starts) + Number(b.duration_minutes) * 60_000).toISOString();
        const mute = {
          id: `0190a1b2-0000-7000-8000-${String(++detectorSeq).padStart(12, "0")}`,
          detector: (b.detector as string | undefined) ?? null,
          rule_id: (b.rule_id as string | undefined) ?? null,
          app_id: (b.app_id as string | undefined) ?? null,
          app: b.app_id === DETECTOR_APP.id ? DETECTOR_APP.name : null,
          endpoint: (b.endpoint as string | undefined) ?? null,
          starts_at: starts,
          ends_at: ends,
          active: Date.parse(starts) <= Date.now() && Date.parse(ends) > Date.now(),
        };
        detectorMutes.push(mute);
        return send(res, 201, mute), true;
      }
      if (req.method === "DELETE" && target) {
        detectorMutes = detectorMutes.filter((m) => m.id !== target);
        return send(res, 204), true;
      }
      return problem(res, 405, "method_not_allowed"), true;
    }
    if (sub === "exclusions" && req.method === "POST" && target) {
      const b = await readBody(req);
      if (typeof b.kind !== "string") return problem(res, 422, "invalid_request"), true;
      const row = {
        id: `0190a1b2-0000-7000-8000-${String(++detectorSeq).padStart(12, "0")}`,
        detector: target,
        kind: b.kind,
        app_id: (b.app_id as string | undefined) ?? null,
        app: b.app_id === DETECTOR_APP.id ? DETECTOR_APP.name : null,
        value: typeof b.value === "string" ? b.value : "",
        created_at: new Date().toISOString(),
      };
      detectorExclusions.push(row);
      return send(res, 201, row), true;
    }
    if (sub === "apps" && req.method === "PUT" && target === "client_error_burst" && subId === DETECTOR_APP.id) {
      const b = await readBody(req);
      detectorOverrides = detectorOverrides.filter((o) => o.app_id !== subId);
      const row = { app_id: subId, app: DETECTOR_APP.name, enabled: (b.enabled as boolean | null) ?? null, sensitivity: (b.sensitivity as string | null) ?? null };
      if (row.enabled !== null || row.sensitivity !== null) detectorOverrides.push(row);
      return send(res, 200, row), true;
    }
    if (req.method !== "PUT" || !target || sub) return problem(res, 405, "method_not_allowed"), true;
    const b = await readBody(req);
    if (target === "client_error_burst") {
      if (typeof b.sensitivity === "string") detectorSensitivity = b.sensitivity;
      return send(res, 200, burst()), true;
    }
    if (typeof b.enabled !== "boolean") return problem(res, 422, "invalid_request"), true;
    detectorEnabled = b.enabled;
    return send(res, 200, out()), true;
  }

  const linksMatch = /^\/api\/v1\/projects\/shop\/incidents\/(\d+)\/links(?:\/([^/]+))?$/.exec(path);
  if (linksMatch) {
    const user = signedInUser(req);
    if (!user) return problem(res, 401, "unauthenticated"), true;
    const found = alertEvents.find((e) => e.ref === Number(linksMatch[1]) && alertRules.some((r) => r.id === e.rule_id));
    if (!found) return problem(res, 404, "not_found"), true;
    await fakeExternalLinks(req, res, user, `incident:${found.ref}`, linksMatch[2], (kind, l) => {
      const response = (found.response ??= { entries: [] });
      response.entries.push({
        id: found.ref * 10 + 10 + response.entries.length, at: new Date().toISOString(), kind, actor: { kind: "user", user_id: user, label: "Fake User" },
        payload: { link_id: l.id, provider: l.provider, url: l.url, title: l.title },
      });
    });
    return true;
  }
  const m = path.match(/^\/api\/v1\/projects\/([^/]+)\/(incidents(?:\/(?:open-count|assignees|(\d+)(?:\/(acknowledge|resolve|reopen|assignee|comments|title|severity|cause|impact|breakdowns|evidence))?))?|alerts\/(rules|channels|events)(?:\/([^/]+)(\/test)?)?)$/);
  if (!m) return false;
  const user = signedInUser(req);
  if (!user) return problem(res, 401, "unauthenticated"), true;
  const slug = decodeURIComponent(m[1]);
  const [, , rawWhat, incidentRefPath, incidentAction, kind, id, test] = m;
  const what = rawWhat.startsWith("incidents") ? (incidentRefPath ? "incidents/ref" : rawWhat) : rawWhat;
  if (slug !== PROJECT) {
    // A project made in onboarding has no alerts yet.
    if (createdProjects.get(slug)?.owner === user && req.method === "GET") {
      if (what === "incidents/open-count") return send(res, 200, { open: 0 }), true;
      return send(res, 200, what === "incidents" ? { incidents: [], next_cursor: "", ingest_degraded: false } : { rules: [], channels: [], events: [], next_cursor: "" }), true;
    }
    return problem(res, 404, "not_found"), true;
  }
  if (queryDown.has(slug) && req.method === "GET") return problem(res, 503, "unavailable"), true;

  if (what === "incidents/assignees") {
    if (req.method !== "GET") return problem(res, 405, "method_not_allowed"), true;
    if (!capabilitiesOf(user).includes("incidents.respond")) return problem(res, 403, "forbidden"), true;
    return send(res, 200, { members: INCIDENT_MEMBERS }), true;
  }
  if (incidentAction && incidentAction !== "impact" && incidentAction !== "breakdowns" && incidentAction !== "evidence") {
    if (req.method !== (incidentAction === "assignee" || incidentAction === "title" || incidentAction === "severity" || incidentAction === "cause" ? "PUT" : "POST")) return problem(res, 405, "method_not_allowed"), true;
    if (!capabilitiesOf(user).includes("incidents.respond")) return problem(res, 403, "forbidden"), true;
    const found = alertEvents.find((e) => e.ref === Number(incidentRefPath) && alertRules.some((r) => r.id === e.rule_id));
    if (!found) return problem(res, 404, "not_found"), true;
    const out = respondToFakeIncident(found, incidentAction, user, await readBody(req));
    return out === "conflict" || out === "invalid" ? problem(res, out === "conflict" ? 409 : 422, out === "conflict" ? "conflict" : "invalid_request") : send(res, 200, incidentDetailOut(found)), true;
  }
  if (what === "incidents" || what === "incidents/open-count" || incidentRefPath) {
    if (req.method !== "GET") return problem(res, 405, "method_not_allowed"), true;
    // Every Alert opened its own Incident, as the engine does (ticket 03): ref = the Alert's number.
    const incidents = alertEvents.filter((e) => alertRules.some((r) => r.id === e.rule_id)).map(incidentOut);
    if (what === "incidents/open-count") return send(res, 200, { open: incidents.filter((i) => i.state !== "resolved").length }), true;
    if (incidentRefPath) {
      const found = alertEvents.find((e) => e.ref === Number(incidentRefPath) && alertRules.some((r) => r.id === e.rule_id));
      if (incidentAction === "impact") return found ? send(res, 200, found.impact ?? { consumers: [], anonymous: { requests: 0, failures: 0, share: 0 }, endpoints: [], peak_failing_share: 0 }) : problem(res, 404, "not_found"), true;
      if (incidentAction === "evidence") {
        if (!found) return problem(res, 404, "not_found"), true;
        return send(res, 200, found.evidence ?? { captured: false, version: 0, versions: [], samples: [], issues: [] }), true;
      }
      if (incidentAction === "breakdowns") {
        if (!found) return problem(res, 404, "not_found"), true;
        const seeded = found.breakdowns;
        const withState = seeded?.dimensions.map((d) => ({ ...d, values: d.values.map((v) => (v.fingerprint === "aaaaaaaaaaaaaaaa" ? { ...v, server_caused: responseServerCaused } : v)) }));
        return send(res, 200, seeded ? { computed: true, dimensions: withState } : { computed: false, dimensions: [] }), true;
      }
      return found ? send(res, 200, incidentDetailOut(found)) : problem(res, 404, "not_found"), true;
    }
    const states = url.searchParams.getAll("state");
    const env = url.searchParams.get("environment");
    const app = url.searchParams.get("app");
    const rule = url.searchParams.get("rule");
    const ofRule = new Set(alertEvents.filter((e) => e.rule_id === rule).map((e) => e.id));
    const listed = incidents
      .filter((i) => (!states.length || states.includes(i.state)) && (!env || i.environment === env) && (!app || i.apps.some((a) => a.id === app)) && (!rule || ofRule.has(i.id)))
      .sort((a, b) => Number(a.state === "resolved") - Number(b.state === "resolved") || SEVERITY_RANK.indexOf(a.severity) - SEVERITY_RANK.indexOf(b.severity) || b.started_at.localeCompare(a.started_at));
    return send(res, 200, { incidents: listed, next_cursor: "", ingest_degraded: ingestDegraded }), true;
  }

  if (kind === "events") {
    const rule = url.searchParams.get("rule_id");
    const all = alertEvents.filter((e) => !rule || e.rule_id === rule).map(eventOut);
    // Pages like the API: `limit` (default 50) from the `cursor` on; the cursor is opaque (an offset here).
    const limit = Math.min(200, Math.max(1, Number(url.searchParams.get("limit") ?? 50) || 50));
    const cursor = url.searchParams.get("cursor") ?? "";
    const from = cursor ? Number(Buffer.from(cursor, "base64url").toString().replace(/^o/, "")) : 0;
    if (cursor && !Number.isInteger(from)) return problem(res, 422, "invalid_request"), true;
    const events = all.slice(from, from + limit);
    const next = from + limit < all.length ? Buffer.from(`o${from + limit}`).toString("base64url") : "";
    return send(res, 200, { events, next_cursor: next }), true;
  }

  if (req.method !== "GET" && !capabilitiesOf(user).includes("alerts.manage")) return problem(res, 403, "forbidden"), true;
  const now = new Date().toISOString();

  if (kind === "rules") {
    if (id === undefined) {
      if (req.method === "GET") return send(res, 200, { rules: [...alertRules].sort((a, b) => a.name.localeCompare(b.name)).map(ruleOut) }), true;
      if (req.method !== "POST") return problem(res, 405, "method_not_allowed"), true;
      const b = await readBody(req);
      const checked = checkRule(b, true);
      if (!checked.ok) return problem(res, checked.status, checked.code), true;
      const r = { id: randomUUID(), app_id: String(b.app_id), ...checked.rule, created_by: user, created_at: now, updated_at: now } as unknown as FakeRule;
      alertRules.push(r);
      return send(res, 201, ruleOut(r)), true;
    }
    const r = alertRules.find((x) => x.id === decodeURIComponent(id));
    if (!r) return problem(res, 404, "not_found"), true;
    if (req.method === "GET") return send(res, 200, ruleOut(r)), true;
    if (req.method === "DELETE") {
      alertRules = alertRules.filter((x) => x !== r);
      alertEvents = alertEvents.filter((e) => e.rule_id !== r.id);
      return send(res, 204), true;
    }
    if (req.method !== "PUT") return problem(res, 405, "method_not_allowed"), true;
    const checked = checkRule(await readBody(req), false);
    if (!checked.ok) return problem(res, checked.status, checked.code), true;
    Object.assign(r, checked.rule, { updated_at: now });
    return send(res, 200, ruleOut(r)), true;
  }

  // Channels: configs are kept but never returned.
  const out = ({ config: _config, ...c }: FakeChannel) => c;
  const taken = (name: string, except?: string) => alertChannels.some((c) => c.id !== except && c.name.toLowerCase() === name.toLowerCase());
  if (id === undefined) {
    if (req.method === "GET") return send(res, 200, { channels: [...alertChannels].sort((a, b) => a.name.localeCompare(b.name)).map(out) }), true;
    if (req.method !== "POST") return problem(res, 405, "method_not_allowed"), true;
    const b = await readBody(req);
    const name = String(b.name ?? "").trim();
    if (!name || !["email", "slack", "teams", "webhook"].includes(String(b.type)) || typeof b.config !== "object" || b.config === null) return problem(res, 422, "validation_failed"), true;
    if (taken(name)) return problem(res, 409, "conflict"), true;
    const c: FakeChannel = { id: randomUUID(), type: String(b.type), name, config: b.config as Record<string, unknown>, created_by: null, created_at: now, updated_at: now };
    alertChannels.push(c);
    return send(res, 201, out(c)), true;
  }
  const c = alertChannels.find((x) => x.id === decodeURIComponent(id));
  if (!c) return problem(res, 404, "not_found"), true;
  if (test) {
    if (req.method !== "POST") return problem(res, 405, "method_not_allowed"), true;
    if (JSON.stringify(c.config).includes("gone")) {
      return send(res, 502, { status: 502, title: "Bad Gateway", detail: "the channel did not accept the test notification: alerts: delivery failed: HTTP 410" }, "application/problem+json"), true;
    }
    return send(res, 200, { sent: true }), true;
  }
  if (req.method === "GET") return send(res, 200, out(c)), true;
  if (req.method === "DELETE") {
    alertChannels = alertChannels.filter((x) => x !== c);
    for (const r of alertRules) r.channel_ids = ((r.channel_ids as string[]) ?? []).filter((x) => x !== c.id);
    return send(res, 204), true;
  }
  if (req.method !== "PUT") return problem(res, 405, "method_not_allowed"), true;
  const b = await readBody(req);
  const name = String(b.name ?? "").trim();
  if (!name) return problem(res, 422, "validation_failed"), true;
  if (taken(name, c.id)) return problem(res, 409, "conflict"), true;
  c.name = name;
  if (typeof b.config === "object" && b.config !== null) c.config = b.config as Record<string, unknown>;
  c.updated_at = now;
  return send(res, 200, out(c)), true;
}

// ---------------------------------------------------------------------------------------------
// Project access, the audit log and key rotation (#804)

/** How long a rotated key keeps working (`RotateAPIKeyInputBody.overlap`). */
const ROTATE_OVERLAP_MS: Record<string, number> = { none: 0, "24h": 24 * 3600_000, "7d": 7 * 24 * 3600_000 };

const hoursAgo = (h: number) => new Date(Date.now() - h * 3600_000).toISOString();
const hoursAhead = (h: number) => new Date(Date.now() + h * 3600_000).toISOString();

/** Fixed ids of the measured seed, so seeds, keys and audit events point at the same people. */
const PEOPLE_IDS = {
  you: "0c9d8e7f-6a5b-4c3d-8e2f-1a0b9c8d7e6f",
  olive: "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d",
  ada: "2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e",
  max: "3c4d5e6f-7a8b-4c9d-8e1f-2a3b4c5d6e7f",
  vera: "4d5e6f7a-8b9c-4d0e-9f2a-3b4c5d6e7f8a",
  priya: "5e6f7a8b-9c0d-4e1f-8a3b-4c5d6e7f8a9b",
  tom: "6f7a8b9c-0d1e-4f2a-9b4c-5d6e7f8a9b0c",
  lena: "7a8b9c0d-1e2f-4a3b-8c5d-6e7f8a9b0c1d",
  sam: "8b9c0d1e-2f3a-4b4c-9d6e-7f8a9b0c1d2e",
} as const;

/**
 * Shop's four measured keys, newest first: the successor of a rotation in daily use, the rotated
 * key in its overlap window, a staging key that expires in six days, and a revoked one.
 */
function measuredKeys(): FakeApiKey[] {
  const successor = "9c0d1e2f-3a4b-4c5d-8e7f-8a9b0c1d2e3f";
  const rotated = "a0b1c2d3-e4f5-4a6b-9c7d-8e9f0a1b2c3d";
  return [
    { id: successor, name: "Production backend", prefix: "apl_live_Hk27sQe", scopes: ["ingest", "apps:create"], created_at: hoursAgo(26), last_used_at: hoursAgo(0.05), last_used_ip: "203.0.113.24", last_used_sdk: "apilenss/0.5.0", environments: ["production"], rotated_from: rotated, created_by: { id: PEOPLE_IDS.ada, name: "Ada Admin" } },
    { id: rotated, name: "Production backend", prefix: "apl_live_Q2x9aZ1", scopes: ["ingest", "apps:create"], created_at: hoursAgo(24 * 61), last_used_at: hoursAgo(3.2), last_used_ip: "203.0.113.24", last_used_sdk: "apilenss/0.4.2", environments: ["production"], expires_at: hoursAhead(22), rotated_to: successor, created_by: { id: PEOPLE_IDS.olive, name: "Olive Owner" } },
    { name: "Staging worker", prefix: "apl_live_r8Lm0Pq", scopes: ["ingest", "read"], created_at: hoursAgo(24 * 19), last_used_at: hoursAgo(41), last_used_ip: "198.51.100.73", last_used_sdk: "apilens-node/0.3.1", environments: ["staging"], expires_at: hoursAhead(24 * 6), rate_limit_per_minute: 6000, created_by: { id: PEOPLE_IDS.priya, name: "Priya Patel" } },
    { name: "Old analytics export", prefix: "apl_live_k3Vn7Ws", scopes: ["read"], created_at: hoursAgo(24 * 120), last_used_at: hoursAgo(24 * 14), last_used_ip: "192.0.2.15", revoked_at: hoursAgo(24 * 12) },
  ].map((k) => seedApiKey({ can_create_apps: k.scopes.includes("apps:create"), ...k }));
}

/** A person of acme as the shop access list derives them: org role, direct grant, dates. */
interface FakePerson {
  user_id: string;
  name: string;
  email: string;
  org_role: Role;
  direct_role: "admin" | "editor" | "viewer" | null;
  added_at: string;
  added_by?: { id: string; name: string };
  last_active_at: string | null;
}

/** Nine people with mixed sources: two org admins and owners, two by the default only, four with a grant, one never signed in. */
function measuredPeople(): FakePerson[] {
  const ada = { id: PEOPLE_IDS.ada, name: "Ada Admin" };
  const p = (id: string, name: string, email: string, org_role: Role, direct: FakePerson["direct_role"], addedDays: number, activeHours: number | null, by?: FakePerson["added_by"]): FakePerson => ({
    user_id: id, name, email, org_role, direct_role: direct, added_at: hoursAgo(addedDays * 24), added_by: direct ? by : undefined, last_active_at: activeHours === null ? null : hoursAgo(activeHours),
  });
  return [
    p(PEOPLE_IDS.you, "Fake User", "you@example.com", "owner", null, 90, 0.1),
    p(PEOPLE_IDS.olive, "Olive Owner", "olive@example.com", "owner", null, 120, 30),
    p(PEOPLE_IDS.ada, "Ada Admin", "ada@example.com", "admin", null, 80, 2),
    p(PEOPLE_IDS.max, "Max Member", "max@example.com", "member", null, 45, 5),
    p(PEOPLE_IDS.vera, "Vera Viewer", "vera@example.com", "viewer", null, 12, 72),
    p(PEOPLE_IDS.priya, "Priya Patel", "priya@example.com", "member", "admin", 20, 1, ada),
    p(PEOPLE_IDS.tom, "Tom Becker", "tom@example.com", "viewer", "editor", 9, 26, ada),
    p(PEOPLE_IDS.lena, "Lena Kovač", "lena@example.com", "member", "viewer", 4, 140, { id: PEOPLE_IDS.olive, name: "Olive Owner" }),
    p(PEOPLE_IDS.sam, "Sam Okafor", "sam@example.com", "viewer", null, 2, null),
  ];
}

/** Two pending org invitations that carry a shop role, one past its expiry. */
function measuredProjectInvitations(): Record<string, unknown>[] {
  const grant = (role: string) => [{ project_id: "c3d4e5f6-a7b8-4c9d-8e0f-1a2b3c4d5e6f", project: PROJECT, project_name: "Shop", role }];
  return [
    { id: "d4e5f6a7-b8c9-4d0e-9f1a-2b3c4d5e6f7a", email: "new.dev@example.com", role: "member", project_grants: grant("editor"), created_at: hoursAgo(20), expires_at: hoursAhead(24 * 7 - 20), resent_at: null, invited_by: { id: PEOPLE_IDS.ada, email: "ada@example.com", name: "Ada Admin" } },
    { id: "e5f6a7b8-c9d0-4e1f-8a2b-3c4d5e6f7a8b", email: "contractor@example.com", role: "viewer", project_grants: grant("viewer"), created_at: hoursAgo(24 * 9), expires_at: hoursAgo(24 * 2), resent_at: null, invited_by: { id: PEOPLE_IDS.olive, email: "olive@example.com", name: "Olive Owner" } },
  ];
}

const accessState = {
  defaultAccess: "org_role" as "org_role" | "viewer" | "none",
  people: measuredPeople(),
  invitations: measuredProjectInvitations(),
  down: false,
};

const PROJECT_RANK = { viewer: 1, editor: 2, admin: 3 } as const;
const PROJECT_ROLE_OF = ["", "viewer", "editor", "admin"] as const;

/** A person's sources and effective role under `def`, as `ListProjectAccess` derives them; null without access. */
function accessMember(p: FakePerson, def: string, caller: string) {
  const sources: Record<string, unknown>[] = [];
  if (p.org_role === "owner" || p.org_role === "admin") sources.push({ kind: "org_role", role: "admin", org_role: p.org_role });
  const byDefault = def === "org_role" ? (p.org_role === "member" ? "editor" : p.org_role === "viewer" ? "viewer" : null) : def === "viewer" && (p.org_role === "member" || p.org_role === "viewer") ? "viewer" : null;
  if (byDefault) sources.push({ kind: "default", role: byDefault, org_role: p.org_role });
  if (p.direct_role) sources.push({ kind: "direct", role: p.direct_role });
  if (sources.length === 0) return null;
  const rank = Math.max(...sources.map((s) => PROJECT_RANK[s.role as keyof typeof PROJECT_RANK]));
  const initials = (p.name || p.email.split("@")[0]).split(/\s+/).map((w) => w[0]?.toUpperCase() ?? "").join("").slice(0, 2);
  return {
    user_id: p.user_id === PEOPLE_IDS.you ? caller : p.user_id,
    name: p.name,
    email: p.email,
    avatar_initials: initials,
    effective_role: PROJECT_ROLE_OF[rank],
    sources,
    direct_role: p.direct_role,
    added_at: p.added_at,
    ...(p.added_by ? { added_by: p.added_by } : {}),
    last_active_at: p.last_active_at,
  };
}

const offsetCursor = (n: number) => Buffer.from(String(n)).toString("base64url");
function offsetOf(cursor: string | null): number | null {
  if (!cursor) return 0;
  const n = Number(Buffer.from(cursor, "base64url").toString());
  return Number.isInteger(n) && n >= 0 ? n : null;
}
function limitOf(q: URLSearchParams): number | null {
  const raw = q.get("limit");
  if (raw === null) return 50;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 && n <= 200 ? n : null;
}

/** The labels of the org-scoped audit catalogue (internal/identity/audit/list.go), in catalogue order. */
const AUDIT_ACTIONS: [string, string][] = [
  ["org.created", "Organization created"], ["org.updated", "Organization updated"], ["org.deleted", "Organization deleted"],
  ["member.added", "Member added"], ["member.role_changed", "Member role changed"], ["member.removed", "Member removed"],
  ["member.joined", "Member joined"], ["invitation.sent", "Invitation sent"], ["invitation.accepted", "Invitation accepted"],
  ["api_key.created", "API key created"], ["api_key.revoked", "API key revoked"], ["sso.updated", "SSO connection updated"],
  ["sso.deleted", "SSO connection deleted"], ["capture_policy.updated", "Capture policy updated"], ["api_key.updated", "API key updated"],
  ["app.created", "App created"], ["app.archived", "App archived"], ["app.restored", "App restored"], ["app.renamed", "App renamed"],
  ["app.merged", "App merged"], ["app.deleted", "App deleted"], ["app.acknowledged", "App acknowledged"],
  ["api_key.rotated", "Api key rotated"], ["project.created", "Project created"], ["project.updated", "Project updated"],
  ["environment.added", "Environment added"], ["environment.updated", "Environment updated"], ["environment.removed", "Environment removed"],
  ["privacy_policy.updated", "Privacy policy updated"], ["invitation.revoked", "Invitation revoked"],
  ["alert_rule.created", "Alert rule created"], ["alert_rule.updated", "Alert rule updated"], ["alert_rule.deleted", "Alert rule deleted"],
  ["alert_channel.created", "Notification channel created"], ["alert_channel.updated", "Notification channel updated"], ["alert_channel.deleted", "Notification channel deleted"],
  ["health_check.created", "Health check created"], ["health_check.deleted", "Health check deleted"],
  ["app_settings.updated", "App settings updated"], ["endpoint_settings.updated", "Endpoint settings updated"],
  ["project_member.added", "Project member added"], ["project_member.role_changed", "Project member role changed"],
  ["project_member.removed", "Project member removed"], ["project.access_changed", "Project access changed"],
  ["audit_log.exported", "Audit log exported"], ["api_key.expired", "Api key expired"],
];

type FakeAuditEvent = Record<string, unknown> & { id: string; time: string; action: string; actor: { type: string; id?: string; label: string }; target?: { type: string; id: string; label: string }; project?: { slug: string; name: string } };

/**
 * Forty events over three weeks, newest first: key work, access changes, settings, apps and
 * alerts on shop, plus a few org-wide ones (invitations, SSO). Ids count down from 40.
 */
function measuredAudit(): FakeAuditEvent[] {
  const people: Record<string, { id: string; label: string; ip: string; ua: string }> = {
    ada: { id: PEOPLE_IDS.ada, label: "Ada Admin", ip: "203.0.113.24", ua: "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_6) AppleWebKit/605.1.15 Safari/17.6" },
    olive: { id: PEOPLE_IDS.olive, label: "Olive Owner", ip: "198.51.100.12", ua: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0 Safari/537.36" },
    priya: { id: PEOPLE_IDS.priya, label: "Priya Patel", ip: "203.0.113.88", ua: "Mozilla/5.0 (X11; Linux x86_64) Firefox/133.0" },
    you: { id: PEOPLE_IDS.you, label: "Fake User", ip: "192.0.2.44", ua: "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_6) Chrome/131.0 Safari/537.36" },
  };
  // [hours ago, action, actor (or "system"), target type, target label, previous, next, org-wide]
  const rows: [number, string, string, string, string, Record<string, unknown>?, Record<string, unknown>?, boolean?][] = [
    [0.6, "api_key.rotated", "ada", "api_key", "Production backend"],
    [3, "project_member.role_changed", "ada", "member", "tom@example.com", { role: "viewer" }, { role: "editor" }],
    [7, "alert_rule.updated", "priya", "alert_rule", "Checkout p95 over 800 ms", { threshold: 1000 }, { threshold: 800 }],
    [19, "invitation.sent", "ada", "invitation", "new.dev@example.com", undefined, undefined, true],
    [26, "api_key.created", "ada", "api_key", "Production backend"],
    [31, "environment.added", "system", "environment", "canary"],
    [44, "app.created", "system", "app", "billing-worker"],
    [52, "project_member.added", "olive", "member", "lena@example.com", undefined, { role: "viewer" }],
    [70, "privacy_policy.updated", "priya", "project", "shop", { mask_headers: ["authorization"] }, { mask_headers: ["authorization", "x-session"] }],
    [81, "capture_policy.updated", "priya", "app", "Shop", { sample_rate: 1 }, { sample_rate: 0.5 }],
    [96, "health_check.created", "priya", "health_check", "GET /healthz"],
    [110, "audit_log.exported", "olive", "project", "shop"],
    [130, "app.renamed", "ada", "app", "Storefront API", { name: "storefront" }, { name: "Storefront API" }],
    [150, "project.access_changed", "olive", "project", "shop", { default_access: "viewer" }, { default_access: "org_role" }],
    [171, "alert_channel.created", "priya", "alert_channel", "#payments-oncall"],
    [190, "sso.updated", "olive", "sso_connection", "acme.example.com", undefined, undefined, true],
    [205, "project_member.added", "ada", "member", "tom@example.com", undefined, { role: "viewer" }],
    [216, "invitation.accepted", "system", "invitation", "tom@example.com", undefined, undefined, true],
    [230, "api_key.updated", "priya", "api_key", "Staging worker", { environments: null }, { environments: ["staging"] }],
    [262, "api_key.expired", "system", "api_key", "Load test"],
    [288, "endpoint_settings.updated", "priya", "endpoint", "POST /charge", { expected_status_codes: [] }, { expected_status_codes: [402] }],
    [300, "project.access_changed", "olive", "project", "shop", { default_access: "org_role" }, { default_access: "viewer" }],
    [312, "environment.updated", "ada", "environment", "production", { color: "gray" }, { color: "red" }],
    [330, "app.archived", "ada", "app", "legacy-cron"],
    [345, "alert_rule.created", "priya", "alert_rule", "Checkout p95 over 800 ms"],
    [360, "member.role_changed", "olive", "member", "ada@example.com", { role: "member" }, { role: "admin" }, true],
    [372, "api_key.revoked", "ada", "api_key", "Old analytics export"],
    [388, "app.merged", "ada", "app", "shop-web"],
    [400, "project_member.removed", "ada", "member", "former@example.com", { role: "editor" }],
    [418, "app_settings.updated", "priya", "app", "Shop", { latency_threshold_ms: null }, { latency_threshold_ms: 400 }],
    [430, "project_member.added", "ada", "member", "priya@example.com", undefined, { role: "admin" }],
    [441, "environment.added", "system", "environment", "staging"],
    [455, "api_key.created", "priya", "api_key", "Staging worker"],
    [468, "invitation.sent", "olive", "invitation", "priya@example.com", undefined, undefined, true],
    [475, "project.updated", "olive", "project", "shop", { name: "shop" }, { name: "Shop" }],
    [482, "alert_channel.updated", "priya", "alert_channel", "#payments-oncall", { name: "#payments" }, { name: "#payments-oncall" }],
    [490, "health_check.deleted", "you", "health_check", "GET /status"],
    [496, "app.created", "system", "app", "storefront"],
    [500, "environment.added", "system", "environment", "production"],
    [503, "project.created", "olive", "project", "shop"],
  ];
  return rows.map(([h, action, who, type, label, previous, next, orgWide], i) => {
    const p = people[who];
    return {
      id: String(rows.length - i),
      time: hoursAgo(h),
      action,
      actor: p ? { type: "user", id: p.id, label: p.label } : { type: "system", label: "System" },
      ip: p?.ip ?? "",
      user_agent: p?.ua ?? "",
      request_id: p ? `req_${(rows.length - i).toString(36).padStart(4, "0")}f8a2c` : "",
      target: { type, id: type === "project" ? "c3d4e5f6-a7b8-4c9d-8e0f-1a2b3c4d5e6f" : `${type}_${i + 1}`, label },
      ...(orgWide ? {} : { project: { slug: PROJECT, name: "Shop" } }),
      changes: previous || next ? { ...(previous ? { previous } : {}), ...(next ? { next } : {}) } : null,
    };
  });
}

const auditState = { events: measuredAudit(), retentionDays: 400, down: false };

/** The audit events of a scope matching the API's filters; a string is an error code. */
function auditMatches(q: URLSearchParams, projectOnly: boolean): FakeAuditEvent[] | string {
  const from = q.get("from");
  const to = q.get("to");
  if ((from && Number.isNaN(Date.parse(from))) || (to && Number.isNaN(Date.parse(to)))) return "invalid_request";
  const action = q.get("action") ?? "";
  const actor = q.get("actor") ?? "";
  const type = q.get("target_type") ?? "";
  const text = (q.get("q") ?? "").toLowerCase();
  return auditState.events.filter(
    (e) =>
      (!projectOnly || e.project) &&
      (!action || (action.endsWith(".") ? e.action.startsWith(action) : e.action === action)) &&
      (!actor || e.actor.id === actor) &&
      (!type || e.target?.type === type) &&
      (!from || Date.parse(e.time) >= Date.parse(from)) &&
      (!to || Date.parse(e.time) < Date.parse(to)) &&
      (!text || (e.target?.label ?? "").toLowerCase().includes(text)),
  );
}

const csvCell = (v: unknown) => {
  const s = v === undefined || v === null ? "" : typeof v === "string" ? v : JSON.stringify(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

/** Shop's access, invitations and audit log, acme's audit log, and their test hooks. True when it answered. */
async function accessAndAudit(req: IncomingMessage, res: ServerResponse, path: string, url: URL): Promise<boolean> {
  const q = url.searchParams;
  if (req.method === "POST" && path === "/__fake/access") {
    const b = await readBody(req);
    accessState.people = Array.isArray(b.members) ? (b.members as FakePerson[]) : measuredPeople();
    accessState.defaultAccess = b.default_access === "viewer" || b.default_access === "none" ? b.default_access : "org_role";
    accessState.invitations = Array.isArray(b.invitations) ? (b.invitations as Record<string, unknown>[]) : measuredProjectInvitations();
    accessState.down = b.down === true;
    return send(res, 204), true;
  }
  if (req.method === "POST" && path === "/__fake/audit") {
    const b = await readBody(req);
    auditState.events = Array.isArray(b.events) ? (b.events as FakeAuditEvent[]) : measuredAudit();
    auditState.retentionDays = typeof b.retention_days === "number" ? b.retention_days : 400;
    auditState.down = b.down === true;
    return send(res, 204), true;
  }

  const audit = path.match(/^\/api\/v1\/(projects|orgs)\/([^/]+)\/audit-events(\/actions|\/export)?$/);
  const access = path.match(/^\/api\/v1\/projects\/([^/]+)\/(access|invitations|members\/([^/]+))$/);
  if (!audit && !access) return false;
  const user = signedInUser(req);
  if (!user) return problem(res, 401, "unauthenticated"), true;
  const allowed = (action: string) => capabilitiesOf(user).includes(action);

  if (audit) {
    const [, kind, rawSlug, sub] = audit;
    const slug = decodeURIComponent(rawSlug);
    if (req.method !== "GET") return problem(res, 405, "method_not_allowed"), true;
    if (kind === "projects" ? slug !== PROJECT : slug !== "acme") return problem(res, 404, "not_found"), true;
    const may = kind === "projects" ? allowed("audit.read") : roleOf(user) === "owner" || roleOf(user) === "admin";
    if (!may) return problem(res, 403, "forbidden"), true;
    if (sub === "/actions") return send(res, 200, { actions: AUDIT_ACTIONS.map(([action, label]) => ({ action, label })) }), true;
    if (auditState.down) return problem(res, 503, "unavailable"), true;
    const matched = auditMatches(q, kind === "projects");
    if (typeof matched === "string") return problem(res, 400, matched), true;
    // The project list leaves the project out: it is the one asked for.
    const shaped = matched.map((e) => (kind === "projects" ? { ...e, project: undefined } : e));
    if (sub === "/export") {
      const header = ["timestamp", "action", "actor_id", "actor_name", "actor_email", "ip", "user_agent", "request_id", "target_type", "target_id", "target_label", "project", "previous", "next"];
      const lines = shaped.map((e) => {
        const changes = (e.changes ?? {}) as { previous?: unknown; next?: unknown };
        return [e.time, e.action, e.actor.id ?? "", e.actor.label, "", e.ip, e.user_agent, e.request_id, e.target?.type, e.target?.id, e.target?.label, e.project?.slug ?? "", changes.previous, changes.next].map(csvCell).join(",");
      });
      res.writeHead(200, {
        "content-type": "text/csv; charset=utf-8",
        "content-disposition": `attachment; filename="${kind === "projects" ? slug : "acme"}-audit-${new Date().toISOString().slice(0, 10)}.csv"`,
        "cache-control": "no-store",
      });
      return res.end([header.join(","), ...lines].join("\n") + "\n"), true;
    }
    const limit = limitOf(q);
    const offset = offsetOf(q.get("cursor"));
    if (limit === null || offset === null) return problem(res, 400, "invalid_request"), true;
    const page = shaped.slice(offset, offset + limit);
    const next = offset + limit < shaped.length ? offsetCursor(offset + limit) : "";
    return send(res, 200, { events: page, next_cursor: next, retention_days: auditState.retentionDays }), true;
  }

  const [, rawSlug, what, rawTarget] = access!;
  if (decodeURIComponent(rawSlug) !== PROJECT) return problem(res, 404, "not_found"), true;
  if (!allowed("project.read")) return problem(res, 404, "not_found"), true;
  const listed = () =>
    accessState.people
      .map((p) => accessMember(p, accessState.defaultAccess, user))
      .filter((m): m is NonNullable<typeof m> => m !== null)
      .sort((a, b) => a.email.localeCompare(b.email));

  if (what === "invitations") {
    if (req.method !== "GET") return problem(res, 405, "method_not_allowed"), true;
    if (!allowed("access.manage")) return problem(res, 403, "forbidden"), true;
    return send(res, 200, [...accessState.invitations].sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))), true;
  }
  if (what === "access" && req.method === "GET") {
    if (accessState.down) return problem(res, 503, "unavailable"), true;
    const role = q.get("role");
    const source = q.get("source");
    if ((role && !(role in PROJECT_RANK)) || (source && !["org_role", "default", "direct"].includes(source))) return problem(res, 400, "invalid_request"), true;
    const limit = limitOf(q);
    const offset = offsetOf(q.get("cursor"));
    if (limit === null || offset === null) return problem(res, 400, "invalid_request"), true;
    const text = (q.get("q") ?? "").toLowerCase();
    const matched = listed().filter(
      (m) =>
        (!text || m.name.toLowerCase().includes(text) || m.email.toLowerCase().includes(text)) &&
        (!role || m.effective_role === role) &&
        (!source || m.sources.some((s) => s.kind === source)),
    );
    const next = offset + limit < matched.length ? offsetCursor(offset + limit) : "";
    return send(res, 200, { default_access: accessState.defaultAccess, members: matched.slice(offset, offset + limit), next_cursor: next }), true;
  }

  // Writes: access.manage and a recent sign-in (#753 D12).
  if (!allowed("access.manage")) return problem(res, 403, "forbidden"), true;
  if (totps.get(bearerOf(req))?.stale) return problem(res, 403, "reauth_required"), true;

  if (what === "access" && req.method === "PATCH") {
    const { default_access: def } = await readBody(req);
    if (def !== "org_role" && def !== "viewer" && def !== "none") return problem(res, 400, "invalid_request"), true;
    const previous = accessState.defaultAccess;
    const lose = def === "none" && previous !== "none" ? accessState.people.filter((p) => (p.org_role === "member" || p.org_role === "viewer") && !p.direct_role).length : 0;
    const dry = q.get("dry_run") === "true";
    if (!dry) accessState.defaultAccess = def;
    return send(res, 200, { default_access: dry ? previous : def, previous_default_access: previous, lose_access: lose, dry_run: dry }), true;
  }
  if (rawTarget !== undefined && (req.method === "PUT" || req.method === "DELETE")) {
    const target = decodeURIComponent(rawTarget);
    let person = accessState.people.find((p) => (p.user_id === PEOPLE_IDS.you ? user : p.user_id) === target);
    let role: unknown;
    if (req.method === "PUT") {
      role = (await readBody(req)).role;
      if (role !== "admin" && role !== "editor" && role !== "viewer") return problem(res, 400, "invalid_request"), true;
    }
    // A member of acme the measured list leaves out (a numbered teammate): a grant adds them to it.
    const joining = person || req.method !== "PUT" ? undefined : membersByUser.get(user)?.find((m) => m.user.id === target);
    if (joining) {
      person = { user_id: target, name: joining.user.name, email: joining.user.email, org_role: joining.role, direct_role: null, added_at: joining.joined_at, last_active_at: joining.last_login_at };
      accessState.people.push(person);
    }
    if (!person) return problem(res, 409, "not_org_member"), true;
    if (req.method === "DELETE") {
      person.direct_role = null;
      person.added_by = undefined;
      return send(res, 204), true;
    }
    if (person.direct_role !== role) {
      if (!person.direct_role) person.added_at = new Date().toISOString();
      person.direct_role = role as FakePerson["direct_role"];
      person.added_by = { id: user, name: "Fake User" };
    }
    return send(res, 200, accessMember(person, accessState.defaultAccess, user)), true;
  }
  return problem(res, 405, "method_not_allowed"), true;
}

// Project settings (#805): general, danger zone (#753 D8, D9), environments (D11), retention (D10).

const SHOP_ID = "c3d4e5f6-a7b8-4c9d-8e0f-1a2b3c4d5e6f";
const MAX_FAKE_ENVIRONMENTS = 20;
const ENV_COLORS = new Set(["gray", "red", "orange", "yellow", "green", "teal", "blue", "purple"]);
const DELETION_GRACE_MS = 7 * 24 * 3600_000;

/** One environment of shop; its position is its index in `projectState.environments`. */
interface FakeEnvironment {
  name: string;
  is_production: boolean;
  color: string | null;
  hidden_at: string | null;
  source: "sdk" | "dashboard";
  first_seen_at: string | null;
  last_seen_at: string | null;
  created_at: string;
  has_data: boolean;
  api_keys: number;
  health_checks: number;
}

/** An environment someone just added: no data, nothing refers to it. */
function newEnvironment(name: string, fields: Partial<FakeEnvironment> = {}): FakeEnvironment {
  return {
    name, is_production: false, color: null, hidden_at: null, source: "dashboard", first_seen_at: null, last_seen_at: null,
    created_at: new Date().toISOString(), has_data: false, api_keys: 0, health_checks: 0, ...fields,
  };
}

/** Five environments: production and staging in daily use, a new canary, an empty preview, a hidden old QA one. */
function measuredEnvironments(): FakeEnvironment[] {
  return [
    newEnvironment("production", { source: "sdk", is_production: true, color: "green", created_at: hoursAgo(500), first_seen_at: hoursAgo(500), last_seen_at: hoursAgo(0.02), has_data: true, api_keys: 2, health_checks: 1 }),
    newEnvironment("staging", { source: "sdk", color: "yellow", created_at: hoursAgo(441), first_seen_at: hoursAgo(441), last_seen_at: hoursAgo(41), has_data: true, api_keys: 1 }),
    newEnvironment("canary", { source: "sdk", color: "orange", created_at: hoursAgo(31), first_seen_at: hoursAgo(31), last_seen_at: hoursAgo(0.5), has_data: true }),
    newEnvironment("preview", { created_at: hoursAgo(72) }),
    newEnvironment("qa-legacy", { source: "sdk", color: "gray", created_at: hoursAgo(24 * 90), first_seen_at: hoursAgo(24 * 90), last_seen_at: hoursAgo(24 * 40), hidden_at: hoursAgo(24 * 10), has_data: true }),
  ];
}

/** One project of acme deleted two days ago, restorable for five more days. */
function measuredDeletedProjects(): Record<string, unknown>[] {
  return [
    { id: "f6a7b8c9-d0e1-4f2a-9b3c-4d5e6f7a8b9c", slug: "legacy-checkout", name: "Legacy checkout", description: "The PHP checkout before the shop rewrite.", created_at: hoursAgo(24 * 400), deleted_at: hoursAgo(48), purge_after: hoursAhead(24 * 5) },
  ];
}

/** The signals as internal/retention lists them, at the install defaults. */
function measuredRetention(): Record<string, unknown>[] {
  return [
    { key: "requests", label: "Requests", period_days: 90, configurable: true, covers: "Individual requests: the request log, request detail with headers and bodies, consumers and exports." },
    { key: "logs", label: "Logs", period_days: 90, configurable: true, covers: "Application log records sent by the SDK, shown with a request's trace." },
    { key: "spans", label: "Spans", period_days: 90, configurable: true, covers: "Trace spans: the waterfall in request detail." },
    { key: "rollups_1m", label: "Per-minute metrics", period_days: 30, configurable: true, covers: "Per-minute traffic, error and latency aggregates behind short-range charts." },
    { key: "rollups_1h", label: "Hourly metrics", period_days: 400, configurable: true, covers: "Hourly traffic, error and latency aggregates behind long-range charts." },
    { key: "resources", label: "Runtime resources", period_days: 30, configurable: true, covers: "Per-minute CPU, memory and runtime health of each SDK process and its container." },
    { key: "resources_1h", label: "Hourly runtime resources", period_days: 400, configurable: true, covers: "Hourly CPU, memory and runtime aggregates behind long-range resource charts." },
    { key: "llm_calls", label: "AI calls", period_days: 90, configurable: true, covers: "Individual LLM calls: tokens, model, latency and the request, endpoint and consumer that made them." },
    { key: "llm_rollups_1m", label: "Per-minute AI metrics", period_days: 30, configurable: true, covers: "Per-minute AI tokens, cost and latency per endpoint and model behind short-range charts." },
    { key: "llm_rollups_1h", label: "Hourly AI metrics", period_days: 400, configurable: true, covers: "Hourly AI tokens, cost and latency per endpoint and model behind long-range charts." },
    { key: "llm_consumer_rollups_1h", label: "Hourly AI metrics by consumer", period_days: 400, configurable: true, covers: "Hourly AI tokens and cost per consumer behind AI spend by consumer." },
    { key: "llm_calls_pending", label: "AI calls being linked", period_days: 9, configurable: false, covers: "AI calls reported by framework spans, held until they are linked to their request (normally within minutes)." },
    { key: "llm_calls_dead", label: "AI calls that could not be stored", period_days: 30, configurable: false, covers: "AI calls from framework spans that could not be stored on their own, kept with the error for an operator." },
    { key: "llm_content", label: "AI prompts and replies", period_days: 14, configurable: true, covers: "The messages and replies of LLM calls, stored only when an SDK captures content and the project allows it." },
    { key: "instance_rollups_1m", label: "Per-instance request metrics", period_days: 30, configurable: false, covers: "Per-minute traffic, error and latency of each SDK process, next to its runtime resources." },
    { key: "deploys", label: "Deploys", period_days: 400, configurable: false, covers: "Deploy markers on charts and the deploy comparison." },
  ];
}

/** shop's fields besides its repository link, which #820 keeps in `shopRepository`. */
interface FakeProject {
  slug: string;
  name: string;
  description: string;
  created_at: string;
  updated_at: string;
  created_by: string | null;
  paused_at: string | null;
  paused_by: string | null;
  deleted_at: string | null;
}

function measuredProject(): FakeProject {
  return {
    slug: PROJECT, name: "Shop", description: "Storefront API: catalogue, cart and checkout.",
    created_at: hoursAgo(503), updated_at: hoursAgo(475), created_by: PEOPLE_IDS.olive, paused_at: null, paused_by: null, deleted_at: null,
  };
}

const projectState = {
  project: measuredProject(),
  environments: measuredEnvironments(),
  deleted: measuredDeletedProjects(),
  retention: measuredRetention(),
  /** How long `GET .../retention` waits before answering (#818: the loading state). */
  retentionDelayMs: 0,
  down: false,
};

/** Shop as the settings operations return it (`Project`), for the signed-in user; the link and templates as #820 derives them. */
function projectOut(user: string): Record<string, unknown> {
  const p = projectState.project;
  const { repository_url, commit_url_template, release_url_template } = shopProject();
  return {
    id: SHOP_ID, slug: p.slug, name: p.name, description: p.description, org_id: "org_fake", org_slug: "acme",
    role: projectRoleOf(capabilitiesOf(user)), environments: projectState.environments.map((e) => e.name).toSorted(),
    created_at: p.created_at, updated_at: p.updated_at, created_by: p.created_by,
    repository_url, commit_url_template, release_url_template,
    paused_at: p.paused_at, paused_by: p.paused_by, canonical_slug: p.slug,
  };
}

function environmentOut(e: FakeEnvironment, position: number): Record<string, unknown> {
  return { ...e, position, hidden: e.hidden_at !== null, deletable: !e.has_data && e.api_keys === 0 && e.health_checks === 0 };
}

const environmentsOut = () => ({ environments: projectState.environments.map(environmentOut), max_environments: MAX_FAKE_ENVIRONMENTS });

/** Shop's general settings, danger zone, environments and retention, and their test hooks. True when it answered. */
async function projectSettings(req: IncomingMessage, res: ServerResponse, path: string): Promise<boolean> {
  if (req.method === "POST" && path === "/__fake/project") {
    const b = await readBody(req);
    const fields = typeof b.project === "object" && b.project !== null ? (b.project as Partial<FakeProject>) : {};
    projectState.project = { ...measuredProject(), ...fields };
    shopRepository = null;
    projectState.deleted = Array.isArray(b.deleted) ? (b.deleted as Record<string, unknown>[]) : measuredDeletedProjects();
    projectState.down = b.down === true;
    return send(res, 204), true;
  }
  if (req.method === "POST" && path === "/__fake/environments") {
    const b = await readBody(req);
    projectState.environments = Array.isArray(b.environments)
      ? (b.environments as (Partial<FakeEnvironment> & { name: string })[]).map((e) => newEnvironment(e.name, e))
      : measuredEnvironments();
    return send(res, 204), true;
  }
  if (req.method === "POST" && path === "/__fake/retention") {
    const b = await readBody(req);
    projectState.retention = Array.isArray(b.signals) ? (b.signals as Record<string, unknown>[]) : measuredRetention();
    projectState.retentionDelayMs = typeof b.delay_ms === "number" ? b.delay_ms : 0;
    return send(res, 204), true;
  }

  const orgPath = path.match(/^\/api\/v1\/orgs\/([^/]+)\/projects\/(?:(deleted)|([^/]+)\/restore)$/);
  const projPath = path.match(/^\/api\/v1\/projects\/([^/]+)(?:\/(rename|pause|resume|retention|environments)(?:\/([^/]+))?)?$/);
  if (!orgPath && !projPath) return false;
  if (projPath && projPath[3] !== undefined && projPath[2] !== "environments") return false;
  const user = signedInUser(req);
  if (!user) return problem(res, 401, "unauthenticated"), true;
  const allowed = (action: string) => capabilitiesOf(user).includes(action);
  const stale = () => totps.get(bearerOf(req))?.stale === true;

  if (orgPath) {
    if (decodeURIComponent(orgPath[1]) !== "acme") return problem(res, 404, "not_found"), true;
    const manager = roleOf(user) === "owner" || roleOf(user) === "admin";
    if (orgPath[2] === "deleted") {
      if (req.method !== "GET") return problem(res, 405, "method_not_allowed"), true;
      if (!manager) return problem(res, 403, "forbidden"), true;
      return send(res, 200, projectState.deleted), true;
    }
    if (req.method !== "POST") return problem(res, 405, "method_not_allowed"), true;
    if (!manager) return problem(res, 403, "forbidden"), true;
    if (stale()) return problem(res, 403, "reauth_required"), true;
    const id = decodeURIComponent(orgPath[3]);
    const row = projectState.deleted.find((d) => d.id === id && Date.parse(String(d.purge_after)) > Date.now());
    if (!row) return problem(res, 404, "not_found"), true;
    projectState.deleted = projectState.deleted.filter((d) => d !== row);
    if (id === SHOP_ID) {
      projectState.project.deleted_at = null;
      return send(res, 200, projectOut(user)), true;
    }
    const none = { environments: [], repository_url: null, commit_url_template: null, release_url_template: null, paused_at: null, paused_by: null };
    return send(res, 200, { ...projectOut(user), ...none, id, slug: row.slug, canonical_slug: row.slug, name: row.name, description: row.description, created_at: row.created_at, updated_at: row.created_at }), true;
  }

  const [, rawSlug, sub, rawEnv] = projPath!;
  const p = projectState.project;
  const slug = decodeURIComponent(rawSlug);
  // The old slug keeps resolving after a rename (#753 D9).
  if ((slug !== p.slug && slug !== PROJECT) || p.deleted_at !== null || !allowed("project.read")) return problem(res, 404, "not_found"), true;
  if (projectState.down) return problem(res, 503, "unavailable"), true;

  if (sub === undefined) {
    if (req.method === "GET") return send(res, 200, projectOut(user)), true;
    if (req.method === "PATCH") {
      if (!allowed("project.update")) return problem(res, 403, "forbidden"), true;
      const b = await readBody(req);
      if (b.slug !== undefined && b.slug !== p.slug) return problem(res, 422, "slug_immutable"), true;
      const invalid = (detail: string) =>
        send(res, 400, { status: 400, title: "Invalid request", code: "invalid_request", detail }, "application/problem+json");
      const next = { name: p.name, description: p.description, repository: shopRepository };
      if (b.name !== undefined) {
        const name = typeof b.name === "string" ? b.name.trim() : "";
        if (!name || [...name].length > 100) return invalid("The name must be 1 to 100 characters."), true;
        next.name = name;
      }
      if (b.description !== undefined) {
        const description = typeof b.description === "string" ? b.description.trim() : null;
        if (description === null || [...description].length > 280) return invalid("The description must be at most 280 characters."), true;
        next.description = description;
      }
      if (b.repository_url !== undefined) {
        const checked = fakeRepositoryUrl(String(b.repository_url));
        if (!checked.ok) return invalid(checked.reason), true;
        next.repository = checked.url || null;
        if (next.repository !== shopRepository && !allowed("capture.manage")) return problem(res, 403, "forbidden"), true;
      }
      if (next.name !== p.name || next.description !== p.description || next.repository !== shopRepository) {
        Object.assign(p, { name: next.name, description: next.description, updated_at: new Date().toISOString() });
        shopRepository = next.repository;
      }
      return send(res, 200, projectOut(user)), true;
    }
    if (req.method === "DELETE") {
      if (!allowed("project.delete")) return problem(res, 403, "forbidden"), true;
      if (stale()) return problem(res, 403, "reauth_required"), true;
      const { confirm } = await readBody(req);
      if (confirm !== p.slug) return problem(res, 422, "confirmation_mismatch"), true;
      const now = Date.now();
      p.deleted_at = new Date(now).toISOString();
      const row = { id: SHOP_ID, slug: p.slug, name: p.name, description: p.description, created_at: p.created_at, deleted_at: p.deleted_at, purge_after: new Date(now + DELETION_GRACE_MS).toISOString() };
      projectState.deleted = [row, ...projectState.deleted];
      return send(res, 200, row), true;
    }
    return problem(res, 405, "method_not_allowed"), true;
  }

  if (sub === "retention") {
    if (req.method !== "GET") return problem(res, 405, "method_not_allowed"), true;
    if (projectState.retentionDelayMs > 0) await new Promise((r) => setTimeout(r, projectState.retentionDelayMs));
    return send(res, 200, { signals: projectState.retention }), true;
  }

  if (sub !== "environments") {
    // rename, pause, resume: the danger zone needs `delete` on the project.
    if (req.method !== "POST") return problem(res, 405, "method_not_allowed"), true;
    if (!allowed("project.delete")) return problem(res, 403, "forbidden"), true;
    if (sub === "rename") {
      if (stale()) return problem(res, 403, "reauth_required"), true;
      const { slug: next } = await readBody(req);
      if (typeof next !== "string" || !ORG_SLUG.test(next)) return problem(res, 422, "invalid_request"), true;
      // The same project may take its old slug back; any other taken or reserved slug is refused.
      if (next !== p.slug && next !== PROJECT && projectSlugTaken(next)) {
        return send(res, 409, { status: 409, title: "slug_taken", code: "slug_taken", suggestions: projectSlugSuggestions(next) }, "application/problem+json"), true;
      }
      if (next !== p.slug) Object.assign(p, { slug: next, updated_at: new Date().toISOString() });
      return send(res, 200, projectOut(user)), true;
    }
    if (sub === "pause" && p.paused_at === null) Object.assign(p, { paused_at: new Date().toISOString(), paused_by: user });
    if (sub === "resume") Object.assign(p, { paused_at: null, paused_by: null });
    return send(res, 200, projectOut(user)), true;
  }

  // Environments: reads need project.read, changes project.update.
  const envs = projectState.environments;
  if (rawEnv === undefined) {
    if (req.method === "GET") return send(res, 200, environmentsOut()), true;
    if (req.method !== "POST") return problem(res, 405, "method_not_allowed"), true;
    if (!allowed("project.update")) return problem(res, 403, "forbidden"), true;
    const { name } = await readBody(req);
    if (typeof name !== "string" || !ENV_NAME.test(name)) return problem(res, 422, "invalid_request"), true;
    if (!envs.some((e) => e.name === name)) {
      if (envs.length >= MAX_FAKE_ENVIRONMENTS) return problem(res, 422, "invalid_request"), true;
      envs.push(newEnvironment(name));
    }
    return send(res, 200, projectOut(user)), true;
  }
  if (rawEnv === "order" && req.method === "PUT") {
    if (!allowed("project.update")) return problem(res, 403, "forbidden"), true;
    const { names } = await readBody(req);
    const valid = Array.isArray(names) && names.length <= MAX_FAKE_ENVIRONMENTS && new Set(names).size === names.length && names.every((n) => envs.some((e) => e.name === n));
    if (!valid) return problem(res, 422, "invalid_request"), true;
    const listed = names as string[];
    projectState.environments = [...listed.map((n) => envs.find((e) => e.name === n)!), ...envs.filter((e) => !listed.includes(e.name))];
    return send(res, 200, environmentsOut()), true;
  }
  const name = decodeURIComponent(rawEnv);
  const at = envs.findIndex((e) => e.name === name);
  if (req.method === "PATCH") {
    if (!allowed("project.update")) return problem(res, 403, "forbidden"), true;
    if (at < 0) return problem(res, 404, "not_found"), true;
    const b = await readBody(req);
    const bad =
      (b.is_production !== undefined && typeof b.is_production !== "boolean") ||
      (b.hidden !== undefined && typeof b.hidden !== "boolean") ||
      (b.color !== undefined && b.color !== "none" && !ENV_COLORS.has(String(b.color))) ||
      (b.position !== undefined && !(Number.isInteger(b.position) && (b.position as number) >= 0));
    if (bad) return problem(res, 422, "invalid_request"), true;
    const env = envs[at];
    if (typeof b.is_production === "boolean") env.is_production = b.is_production;
    if (b.color !== undefined) env.color = b.color === "none" ? null : String(b.color);
    if (typeof b.hidden === "boolean" && b.hidden !== (env.hidden_at !== null)) env.hidden_at = b.hidden ? new Date().toISOString() : null;
    if (typeof b.position === "number") {
      envs.splice(at, 1);
      envs.splice(Math.min(b.position, envs.length), 0, env);
    }
    return send(res, 200, environmentOut(env, envs.indexOf(env))), true;
  }
  if (req.method === "DELETE") {
    if (!allowed("project.update")) return problem(res, 403, "forbidden"), true;
    if (at >= 0) {
      if (!environmentOut(envs[at], at).deletable) return problem(res, 409, "environment_in_use"), true;
      envs.splice(at, 1);
    }
    return send(res, 200, projectOut(user)), true;
  }
  return problem(res, 405, "method_not_allowed"), true;
}

createServer((req, res) => {
  handle(req, res).catch((err) => {
    console.error(err);
    if (!res.headersSent) problem(res, 500, "internal_error");
  });
}).listen(PORT, () => console.log(`fake identity on ${SELF} (ui ${UI_URL})`));

// The GitHub App and the Repository connection (Incidents v2, ticket 18) --------------------

interface RepoHost {
  instanceAdmin: boolean;
  app: boolean;
  /** acme's connection; null until GitHub's install redirect (or GitLab's authorize redirect) connected it. */
  connection: "active" | "broken" | null;
  kind: "github" | "gitlab";
  repositories: string[];
  /** App id → the repository it picked from the connection. */
  picked: Map<string, string>;
}

const repoHostDefaults = (): RepoHost => ({ instanceAdmin: false, app: false, connection: null, kind: "github", repositories: ["acme/shop", "acme/api"], picked: new Map() });
let repoHost: RepoHost = repoHostDefaults();
const resetRepoHost = () => {
  repoHost = repoHostDefaults();
};
const MANIFEST_STATE = "fake-manifest-state";
const INSTALL_STATE = "fake-install-state";
const GITLAB_STATE = "fake-gitlab-state";
const GITLAB_CODE = "fake-gitlab-code";
const GITHUB_USER_CODE = "fake-github-user-code";

const gitHubApp = () =>
  repoHost.app
    ? { created: true, base_url: SELF, app_id: 4242, slug: "apilens-fake", html_url: `${SELF}/__fake/github/apps/apilens-fake`, created_at: new Date().toISOString() }
    : { created: false };

const repositoryConnection = () => ({
  kind: repoHost.kind,
  base_url: repoHost.kind === "gitlab" ? "https://gitlab.com" : SELF,
  installation_id: repoHost.kind === "gitlab" ? 0 : 77,
  account_login: repoHost.kind === "gitlab" ? "acme-gl" : "acme-gh",
  status: repoHost.connection,
  broken_at: repoHost.connection === "broken" ? new Date().toISOString() : null,
  created_at: new Date().toISOString(),
});

async function repositoryHost(req: IncomingMessage, res: ServerResponse, path: string, url: URL): Promise<boolean> {
  if (req.method === "POST" && path === "/__fake/repository-connection") {
    const b = await readBody(req);
    repoHost = repoHostDefaults();
    repoHost.instanceAdmin = b.instance_admin === true;
    repoHost.app = b.app === true;
    if (b.connection === "active" || b.connection === "broken") repoHost.connection = b.connection;
    if (b.kind === "gitlab") repoHost.kind = "gitlab";
    if (Array.isArray(b.repositories)) repoHost.repositories = b.repositories.map(String);
    for (const [id, repo] of Object.entries((b.picked ?? {}) as Record<string, string>)) repoHost.picked.set(id, repo);
    send(res, 204);
    return true;
  }
  // GitHub's own pages, as the browser reaches them: the manifest form post and the App's install page.
  if (req.method === "POST" && path === "/__fake/github/settings/apps/new") {
    const state = url.searchParams.get("state") ?? "";
    res.writeHead(303, { location: `${UI_URL}/settings/github-app?code=fake-code&state=${encodeURIComponent(state)}` });
    res.end();
    return true;
  }
  if (req.method === "GET" && path === "/__fake/github/apps/apilens-fake/installations/new") {
    redirect(res, `${UI_URL}/github/installed?code=${GITHUB_USER_CODE}&installation_id=77&setup_action=install&state=${encodeURIComponent(url.searchParams.get("state") ?? "")}`);
    return true;
  }

  // GitLab's authorize page: the admin approves the application and GitLab redirects back with a code.
  if (req.method === "GET" && path === "/__fake/gitlab/oauth/authorize") {
    redirect(res, `${UI_URL}/gitlab/authorized?code=${GITLAB_CODE}&state=${encodeURIComponent(url.searchParams.get("state") ?? "")}`);
    return true;
  }

  if (path === "/api/v1/instance/github-app" || path === "/api/v1/instance/github-app/manifest") {
    const user = signedInUser(req);
    if (!user) return problem(res, 401, "unauthenticated"), true;
    if (!repoHost.instanceAdmin) return problem(res, 403, "forbidden"), true;
    if (req.method === "GET" && path.endsWith("/github-app")) return send(res, 200, gitHubApp()), true;
    if (req.method === "POST" && path.endsWith("/manifest")) {
      if (repoHost.app) return problem(res, 409, "github_app_exists"), true;
      const b = await readBody(req);
      if (typeof b.base_url !== "string" || !/^https?:\/\/[^/]+$/.test(b.base_url)) return problem(res, 400, "invalid_request"), true;
      send(res, 200, {
        post_url: `${SELF}/__fake/github/settings/apps/new?state=${MANIFEST_STATE}`,
        manifest: JSON.stringify({ name: "APILens fake", hook_attributes: { url: UI_URL, active: false }, default_permissions: { contents: "read", metadata: "read" } }),
      });
      return true;
    }
    if (req.method === "POST") {
      const b = await readBody(req);
      if (repoHost.app) return problem(res, 409, "github_app_exists"), true;
      if (b.state !== MANIFEST_STATE) return problem(res, 400, "invalid_state"), true;
      repoHost.app = true;
      return send(res, 201, gitHubApp()), true;
    }
  }

  const org = path.match(/^\/api\/v1\/orgs\/([^/]+)\/repository-connection(\/github|\/gitlab|\/gitlab\/authorize)?$/);
  if (org) {
    const user = signedInUser(req);
    if (!user || !membersByUser.has(user)) return problem(res, 401, "unauthenticated"), true;
    if (decodeURIComponent(org[1]) !== "acme") return problem(res, 404, "not_found"), true;
    if (roleOf(user) !== "owner" && roleOf(user) !== "admin") return problem(res, 403, "forbidden"), true;
    if (req.method === "GET" && !org[2]) {
      send(res, 200, {
        github_app: gitHubApp(),
        install_url: repoHost.app ? `${SELF}/__fake/github/apps/apilens-fake/installations/new?state=acme.${INSTALL_STATE}` : null,
        ...(repoHost.connection ? { connection: repositoryConnection() } : {}),
        gitlab_redirect_uri: `${UI_URL}/gitlab/authorized`,
      });
      return true;
    }
    if (req.method === "POST" && org[2] === "/gitlab/authorize") {
      const b = await readBody(req);
      const base = typeof b.base_url === "string" ? b.base_url : "";
      if (!/^https?:\/\/[^/]+$/.test(base) || !b.application_id || !b.secret) return problem(res, 400, "invalid_request"), true;
      const q = new URLSearchParams({ client_id: String(b.application_id), redirect_uri: `${UI_URL}/gitlab/authorized`, response_type: "code", state: `acme.${GITLAB_STATE}`, scope: "read_api" });
      return send(res, 200, { authorize_url: `${SELF}/__fake/gitlab/oauth/authorize?${q}` }), true;
    }
    if (req.method === "POST" && org[2] === "/gitlab") {
      const b = await readBody(req);
      if (b.state !== `acme.${GITLAB_STATE}`) return problem(res, 400, "invalid_state"), true;
      if (b.code !== GITLAB_CODE) return problem(res, 400, "invalid_request"), true;
      repoHost.kind = "gitlab";
      repoHost.connection = "active";
      repoHost.picked.clear();
      return send(res, 201, repositoryConnection()), true;
    }
    if (req.method === "POST" && org[2] === "/github") {
      const b = await readBody(req);
      if (!repoHost.app) return problem(res, 409, "github_app_not_created"), true;
      if (b.state !== `acme.${INSTALL_STATE}`) return problem(res, 400, "invalid_state"), true;
      if (b.code !== GITHUB_USER_CODE) return problem(res, 400, "invalid_request"), true;
      if (b.installation_id !== 77) return problem(res, 422, "installation_not_found"), true;
      repoHost.kind = "github";
      repoHost.connection = "active";
      return send(res, 201, repositoryConnection()), true;
    }
    if (req.method === "DELETE" && !org[2]) {
      if (!repoHost.connection) return problem(res, 409, "repository_connection_not_found"), true;
      repoHost.connection = null;
      repoHost.kind = "github";
      repoHost.picked.clear();
      return send(res, 204), true;
    }
  }

  const app = path.match(/^\/api\/v1\/apps\/([^/]+)\/connected-(repositories|repository)$/);
  if (app) {
    const user = signedInUser(req);
    if (!user) return problem(res, 401, "unauthenticated"), true;
    const id = decodeURIComponent(app[1]);
    if (!shopApps.some((a) => a.id === id)) return problem(res, 404, "not_found"), true;
    if (!capabilitiesOf(user).includes("capture.manage")) return problem(res, 403, "forbidden"), true;
    const answer = () => ({
      connection: repoHost.connection ?? "none",
      selected: repoHost.picked.get(id) ?? null,
      repositories: repoHost.connection === "active" ? repoHost.repositories.map((full_name) => ({ full_name, html_url: `${SELF}/${full_name}`, private: false })) : [],
    });
    if (req.method === "GET" && app[2] === "repositories") return send(res, 200, answer()), true;
    if (req.method === "PUT" && app[2] === "repository") {
      const b = await readBody(req);
      if (!repoHost.connection) return problem(res, 409, "repository_connection_not_found"), true;
      if (repoHost.connection === "broken") return problem(res, 409, "repository_connection_broken"), true;
      const repo = String(b.repository ?? "");
      if (repo && !repoHost.repositories.includes(repo)) return problem(res, 422, "repository_not_connected"), true;
      if (repo) repoHost.picked.set(id, repo);
      else repoHost.picked.delete(id);
      return send(res, 200, answer()), true;
    }
  }
  return false;
}
