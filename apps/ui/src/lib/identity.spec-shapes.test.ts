// The access, audit and key types of identity.ts (#804), and those of one trace (ADR 0028), against api/openapi/apilens.v1.json: each
// fixture below is typed with every field set, so TypeScript rejects a field the type lacks and
// this test rejects a field the spec lacks or the spec requires that the type leaves out.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import type {
  AccessMember,
  AccessSource,
  ApiKey,
  AuditAction,
  AuditActor,
  AuditEvent,
  AuditEvents,
  AuditTarget,
  DefaultAccessChange,
  Invitation,
  InvitationProjectGrant,
  KeyCreator,
  LightLog,
  LightSpan,
  LightTrace,
  ProjectAccess,
  RotatedApiKey,
  TraceMatches,
  TraceSpanRead,
  TraceSummary,
} from "./identity";

vi.mock("server-only", () => ({}));

interface Schema {
  properties?: Record<string, unknown>;
  required?: string[];
}
const spec = JSON.parse(
  readFileSync(fileURLToPath(new URL("../../../../api/openapi/apilens.v1.json", import.meta.url)), "utf8"),
) as { components: { schemas: Record<string, Schema> } };

const T = "2026-11-13T10:00:00Z";
const ID = "3f0e8c1a-2b4d-4e6f-8a1b-2c3d4e5f6a7b";

const source: Required<AccessSource> = { kind: "default", role: "editor", org_role: "member" };
const member: Required<AccessMember> = {
  user_id: ID,
  name: "Max Member",
  email: "max@example.com",
  avatar_initials: "MM",
  effective_role: "editor",
  sources: [source],
  direct_role: null,
  added_at: T,
  added_by: { id: ID, name: "Ada Admin" },
  last_active_at: null,
};
const access: Required<ProjectAccess> = { default_access: "org_role", members: [member], next_cursor: "" };
const change: Required<DefaultAccessChange> = { default_access: "none", previous_default_access: "org_role", lose_access: 3, dry_run: false };
const actor: Required<AuditActor> = { type: "user", id: ID, label: "Ada Admin" };
const target: Required<AuditTarget> = { type: "api_key", id: ID, label: "Production backend" };
const event: Required<AuditEvent> = {
  id: "1",
  time: T,
  action: "api_key.created",
  actor,
  ip: "203.0.113.7",
  user_agent: "Mozilla/5.0",
  request_id: "req_1",
  target,
  project: { slug: "shop", name: "Shop" },
  changes: null,
};
const events: Required<AuditEvents> = { events: [event], next_cursor: "", retention_days: 400 };
const action: Required<AuditAction> = { action: "api_key.created", label: "API key created" };
const creator: Required<KeyCreator> = { id: ID, name: "Ada Admin" };
const key: Required<ApiKey> = {
  id: ID,
  name: "Production backend",
  prefix: "apl_live_Q2x9aZ1",
  scopes: ["ingest"],
  can_create_apps: true,
  app_ids: null,
  apps_seen: [],
  last_used_at: T,
  created_at: T,
  expires_at: null,
  revoked_at: null,
  created_by: creator,
  environments: ["production"],
  allowed_origins: null,
  last_used_ip: "203.0.113.7",
  last_used_sdk: "apilenss/0.5.0",
  rate_limit_per_minute: null,
  rotated_from: null,
  rotated_to: null,
};
const rotated: Required<RotatedApiKey> = { ...key, key: "apl_live_secret", previous: key };
const grant: Required<InvitationProjectGrant> = { project_id: ID, project: "shop", project_name: "Shop", role: "viewer" };
const invitation: Required<Invitation> = {
  id: ID,
  email: "new.dev@example.com",
  role: "member",
  created_at: T,
  expires_at: T,
  resent_at: null,
  invited_by: { id: ID, email: "ada@example.com", name: "Ada Admin" },
  project_grants: [grant],
};

const TRACE = "4bf92f3577b34da6a3ce929d0e0e4736";
const SPAN = "00f067aa0ba902b7";
const lightSpan: Required<LightSpan> = {
  span_id: SPAN,
  parent_span_id: "",
  name: "POST /v1/charges",
  kind: "server",
  service_name: "payments-api",
  start: T,
  duration_ms: 2410,
  status: "error",
  status_code: 500,
  dep_kind: "",
  has_exception: true,
};
const lightLog: Required<LightLog> = { id: "bG9n", span_id: SPAN, timestamp: T, level: "ERROR", message: "card_declined", message_truncated: false, exception: true };
const lightTrace: Required<LightTrace> = { trace_id: TRACE, spans: [lightSpan], logs: [lightLog], spans_truncated: false, logs_truncated: false, range_limited: false };
const summary: Required<TraceSummary> = {
  trace_id: TRACE,
  start: T,
  duration_ms: 2410,
  status: "error",
  spans: 1,
  errors: 1,
  logs: 1,
  issues: 1,
  release: "2026.12.30",
  client: "curl/8.14.1",
  browser: { view_path: "/checkout", browser_name: "Firefox", browser_version: "139", os_name: "macOS", vitals: [{ name: "LCP", value: 2100 }] },
  has_root: true,
  root_name: "POST /v1/charges",
  root_status_code: 500,
  environment: "production",
  services: ["payments-api"],
  db_calls: 0,
  db_ms: 0,
  http_calls: 0,
  http_ms: 0,
  requests: [],
  attribution: { kind: "request", reason: "", job_name: "", method: "POST", path: "/v1/charges", consumer_id: "", detail_sampled_out: false },
  performance_issues: [],
  range_limited: false,
};
const spanRead: Required<TraceSpanRead> = {
  trace_id: TRACE,
  span: { span_id: SPAN, parent_span_id: "", name: "", kind: "", service_name: "", start: T, duration_ms: 0, status: "ok", status_code: 0, status_message: "", attributes: {}, events: [], links: [] },
};
const found: Required<TraceMatches> = { trace_id: TRACE, span_ids: [SPAN], total: 1, range_limited: false };

const cases: [string, object][] = [
  ["AccessSource", source],
  ["AccessMember", member],
  ["ListProjectAccessOutputBody", access],
  ["SetDefaultAccessOutputBody", change],
  ["AuditActor", actor],
  ["AuditTarget", target],
  ["AuditEvent", event],
  ["ListAuditEventsOutputBody", events],
  ["AuditAction", action],
  ["KeyCreator", creator],
  ["APIKey", key],
  ["RotatedAPIKey", rotated],
  ["InvitationProjectGrant", grant],
  ["Invitation", invitation],
  ["TraceSummaryOutputBody", summary],
  ["LightSpan", lightSpan],
  ["LightLog", lightLog],
  ["LightTraceOutputBody", lightTrace],
  ["TraceSpanOutputBody", spanRead],
  ["TraceFindOutputBody", found],
];

describe("access, audit, key and trace types match the committed OpenAPI spec", () => {
  it.each(cases)("%s", (name, fixture) => {
    const schema = spec.components.schemas[name];
    expect(schema, `${name} is not in the spec`).toBeDefined();
    const props = Object.keys(schema.properties ?? {}).filter((p) => p !== "$schema").sort();
    expect(Object.keys(fixture).sort()).toEqual(props);
  });
});
