// View definitions (`VIEWS`, `SECTIONS`, settings pages). Tenancy (user, orgs, projects, roles)
// is real: it comes from `GET /users/me/context` via `lib/auth/server.ts` and `lib/scope.ts`.
// The services below (the top bar's service picker) are still sample data, keyed by sample project
// slugs. Apps are real: the Apps overview (#591) reads them from `GET /project` and `/apps/{id}/status`.

export type Health = "ok" | "warn" | "error" | "info" | "none";

export interface Service {
  slug: string;
  project: string;
  health: Health;
  fact: string;
}

export const SERVICES: Service[] = [
  { slug: "checkout-api", project: "platform", health: "warn", fact: "412ms" },
  { slug: "charges-svc", project: "platform", health: "warn", fact: "388ms" },
  { slug: "refunds-worker", project: "platform", health: "error", fact: "6% 5xx" },
  { slug: "ledger-db", project: "platform", health: "ok", fact: "quiet" },
  { slug: "fraud-score", project: "platform", health: "ok", fact: "quiet" },
  { slug: "auth-api", project: "identity", health: "ok", fact: "quiet" },
  { slug: "sessions-svc", project: "identity", health: "ok", fact: "quiet" },
  { slug: "mfa-worker", project: "identity", health: "ok", fact: "quiet" },
  { slug: "web-bff", project: "storefront", health: "info", fact: "deploying" },
  { slug: "catalog-api", project: "storefront", health: "ok", fact: "quiet" },
  { slug: "cart-svc", project: "storefront", health: "ok", fact: "quiet" },
  { slug: "search-svc", project: "storefront", health: "ok", fact: "quiet" },
  { slug: "email-worker", project: "notifications", health: "ok", fact: "quiet" },
  { slug: "push-svc", project: "notifications", health: "ok", fact: "quiet" },
  { slug: "inference-api", project: "ml-gateway", health: "ok", fact: "quiet" },
  { slug: "model-registry", project: "ml-gateway", health: "ok", fact: "quiet" },
  { slug: "feature-store", project: "ml-gateway", health: "ok", fact: "quiet" },
  { slug: "orders-api", project: "orders", health: "info", fact: "client" },
  { slug: "invoices-svc", project: "orders", health: "ok", fact: "quiet" },
  { slug: "returns-svc", project: "orders", health: "ok", fact: "quiet" },
  { slug: "shipping-svc", project: "orders", health: "ok", fact: "quiet" },
  { slug: "demo-api", project: "scratch", health: "none", fact: "idle 9d" },
];

export const VIEWS = [
  // Its badge is the open incident count from the API (#610), not part of the definition.
  { slug: "incidents", label: "Incidents", section: "Monitor" },
  { slug: "explore", label: "Explore", section: "Monitor" },
  { slug: "traffic", label: "Traffic", section: "Monitor" },
  { slug: "errors", label: "Errors", section: "Monitor" },
  { slug: "performance", label: "Performance", section: "Monitor" },
  // Stored traces and what the requests call (ADR 0012).
  { slug: "traces", label: "Traces", section: "Monitor" },
  // Application logs linked to their request (ADR 0025); offered once the install releases the section (sections.logs).
  { slug: "logs", label: "Logs", section: "Monitor" },
  { slug: "consumers", label: "Consumers", section: "Monitor" },
  // The browser app as its users saw it (ADR 0019): an overview, and the recordings of sessions
  // (ADR 0020) under it at /replays. Offered once the install releases the section (sections.rum).
  { slug: "rum", label: "Real users", section: "Monitor" },
  { slug: "apps", label: "Apps", section: "Catalog" },
  // Releases (ADR 0026): every version an app reports, its health, deploys, commits and issues.
  { slug: "releases", label: "Releases", section: "Catalog" },
  { slug: "access", label: "Access", section: "Configure" },
] as const;
/** Where a project opens. Incidents and Errors are "Coming soon", so Traffic. */
export const HOME_VIEW = "traffic";
export const SECTIONS = ["Monitor", "Catalog", "Configure"] as const;
export type Section = (typeof SECTIONS)[number];
/** Primary rail areas (Sentry-style): icon + short label; each opens its first page. */
export const appsOf = (projectSlug: string) => SERVICES.filter((s) => s.project === projectSlug);
/** Project-level page, linked from the sidebar: /project/<project>/settings. */
export const PROJECT_SETTINGS = { slug: "settings", label: "Project settings", crumb: "Settings", lead: "Configure this project, its data and its alerts." } as const;

/** Organization-level page (not a project view): linked from the sidebar, lives at /org/<org>/general. */
export const ORG_SETTINGS = { label: "Organization settings", crumb: "Settings" } as const;
export type ViewSlug = (typeof VIEWS)[number]["slug"];
